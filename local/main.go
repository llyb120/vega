// Vega local execution agent. It connects directly to its bound website.
package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const (
	localAddress = "127.0.0.1:47673"
	maxBody      = 48 << 20
	maxOutput    = 2 << 20
)

type Agent struct {
	mu              sync.Mutex
	config          Config
	configPath      string
	dataDir         string
	pinnedOrigin    string
	configToken     string
	pendingOrigins  map[string]bool
	connections     map[*Conn]struct{}
	direct          map[string]*directConnection
	resumeInstances map[string]string
	updating        bool
	editing         bool
	context         context.Context
	lastSite        string
	deviceAuthURL   string // Pending authorization in the system browser; never sent to the renderer.
	runtime         *RuntimeView
	lastExtension   string
}

func main() {
	detachConsole()
	if len(os.Args) > 1 {
		switch os.Args[1] {
		case "--version":
			fmt.Println(clientVersion)
			return
		case "--apply-update":
			must(applyUpdate(os.Args[2:]))
			return
		case "--butterfly-preview":
			// 只为看气泡与任务栏蝴蚋长什么样：真实提示来自 appuse（第二个参数 running/needs_review 看两种态）。
			kind := "needs_review"
			if len(os.Args) > 2 {
				kind = os.Args[2]
			}
			previewMain(func() {
				if kind == "confirm" {
					// 走 appuse 真正那条路：卡上点了什么、倒计时到了没有，都看最后这行输出。
					fmt.Println("confirm:", appuseConfirmInput("preview"))
					return
				}
				butterflyChipStart()
				if kind == "running" {
					butterflyNotify("running", "正在用鼠标键盘操作这台电脑（appuse act），期间请不要抢鼠标")
				} else {
					butterflyNotify("needs_review", "appuse 可能已经部分执行：点击后输入文字可能已发出；请核对屏幕上的实际结果")
				}
				time.Sleep(20 * time.Second)
			})
			return
		case "--glow-preview":
			// 只为看光效与剑形指针：与 appuse 点亮时完全同一条路径（持有租约 → 亮光效/换指针 → 还原）。
			previewMain(func() {
				glowStart()
				lease, err := appuseAcquireInput("preview", "act")
				if err != nil {
					fmt.Fprintln(os.Stderr, "vega-local:", err)
					return
				}
				glowHold()
				time.Sleep(12 * time.Second)
				glowRelease()
				lease.release()
			})
			return
		case "--grab-preview":
			// 抓屏自检：DXGI 与 GDI 各抓一帧逐像素比对，证明“优先 DXGI + 失败回退”没把画面弄坏。
			if err := grabPreview(); err != nil {
				fmt.Fprintln(os.Stderr, "vega-local:", err)
				os.Exit(1)
			}
			return
		case "--butterfly-panel-open":
			// 只验证入口：像点托盘一样拉起（或唤到前面）面板，然后退出，不再持有它。
			url := "http://127.0.0.1:8080/"
			if len(os.Args) > 2 {
				url = os.Args[2]
			}
			fmt.Println(butterflyPanelOpen(url))
			return
		case "--butterfly-panel":
			// 由客户端拉起的面板子进程：go run . --butterfly-panel <assistant-url>
			url := "http://127.0.0.1:8080/"
			if len(os.Args) > 2 {
				url = os.Args[2]
			}
			if !butterflyPanelRun(url) {
				fmt.Fprintln(os.Stderr, "vega-local: WebView2 不可用，无法打开牵牛星窗口")
			}
			return
		}
	}
	a, err := newAgent()
	if err != nil {
		alertUser(err.Error())
		return
	}
	runningAgent = a
	// 进程被强杀时品牌指针会留到下次登录：启动时无条件还原用户自己的指针。
	appuseResetCursorOnStart()
	glowStart()
	keyDir = filepath.Join(a.dataDir, "keys")
	a.clientLog("启动 %s · 站点 %s · 数据目录 %s", clientVersion, a.pinnedOrigin, a.dataDir)
	clearKeys()
	lis, err := net.Listen("tcp", localAddress)
	if err != nil {
		// 一个安装目录只跑一份：另一个站点的客户端已占用本机端口。
		alertUser("另一个站点的客户端正在运行。本机同一时间只能运行一个客户端，请先在托盘退出它，再启动这一个。")
		return
	}
	browserServer, browserErr := localChrome.start()
	if browserErr != nil {
		fmt.Fprintln(os.Stderr, "vega-local browser:", browserErr)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/config/"+a.configToken, a.configure)
	a.assistantMount(mux) // 兼容设备聊天通道与旧入口跳转
	a.webAppMount(mux)    // 本地打包的 Vega Web 界面与同源反代
	srv := &http.Server{Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	go func() { _ = srv.Serve(lis) }()
	ctx, cancel := context.WithCancel(context.Background())
	must(notifyUpdateReady())
	// 客户端主动发起站点授权，获准后直接连接；网页不访问本机。
	a.mu.Lock()
	needsAuthorization := len(a.config.Servers) == 0
	a.mu.Unlock()
	a.startConnections(ctx)
	if needsAuthorization {
		go a.authorizeDevice(ctx)
	}
	setSiteLabel(a.siteLabel())
	butterflySetEnabled(a.config.Butterfly)
	setAppuseConfirmSeconds(a.config.ConfirmSeconds)
	setSshKeysAllowed(a.config.sshKeysAllowed())
	// 默认用客户端自己的无头 Chrome；设置里选「我自己的 Chrome」就不拉起。
	a.applyBrowserMode()
	go headlessReclaim(ctx)
	showPanel := func(url string) {
		butterflyPanelTarget(a.dataDir, url)
		if !butterflyPanelOpen(url) {
			openBrowser(url)
		}
	}
	configure := func() {
		showPanel("http://" + localAddress + "/config/" + a.configToken)
	}
	butterflySetOpen(func() {
		if url := a.assistantURL(); url != "" {
			showPanel(url)
		} else {
			configure()
		}
	})
	fmt.Fprintln(os.Stderr, "vega-local: web UI at http://"+localAddress+"/")
	fmt.Fprintln(os.Stderr, "vega-local: connection settings at http://"+localAddress+"/config/"+a.configToken)
	a.clientLog("本地端口 %s 已启用（浏览器需在同一台电脑打开站点）", localAddress)
	quit := func() {
		headlessStop()
		butterflyPanelClose()
		cancel()
		a.mu.Lock()
		for conn := range a.connections {
			_ = conn.Close()
		}
		runners := make([]*jobRunner, 0, len(a.direct))
		for _, connection := range a.direct {
			if connection != nil && connection.jobs != nil {
				runners = append(runners, connection.jobs)
			}
		}
		a.mu.Unlock()
		killRunnersBashJobs(runners, 2*time.Second)
		_ = srv.Close()
		if browserServer != nil {
			_ = browserServer.Close()
		}
		os.Exit(0)
	}
	go a.autoUpdate(ctx, quit)
	systrayRun(configure, quit)
}

type job struct {
	Busy    bool            `json:"busy"`
	Type    string          `json:"type"`
	ID      string          `json:"id"`
	Op      string          `json:"op"`
	Args    json.RawMessage `json:"args"`
	JobID   string          `json:"jobId,omitempty"`
	GraceMs int             `json:"graceMs,omitempty"`
	// task_status 推送：服务端算好的任务栏五档（对齐 Nova taskbar_status）。
	Status  *jobStatus    `json:"status"`
	Runtime *RuntimeView  `json:"runtime,omitempty"`
	Nodes   []RuntimeNode `json:"nodes,omitempty"`
}

func runtimeFromJob(j job) (RuntimeView, bool) {
	if j.Runtime != nil {
		return *j.Runtime, true
	}
	if j.Type == "runtime" {
		return RuntimeView{Nodes: j.Nodes}, true
	}
	return RuntimeView{}, false
}

type jobStatus struct {
	Kind     string `json:"kind"`
	Text     string `json:"text"`
	Trailing string `json:"trailing"`
	Detail   string `json:"detail"`
	Thread   string `json:"thread"`
}

// serveWS 是网页在本机发起的配对：网页 POST 一条登录票据，这里用 SSE 一路回报进度。
func (a *Agent) serveWS(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "POST required", http.StatusMethodNotAllowed)
		return
	}
	origin := r.Header.Get("Origin")
	// 不认识的来源连状态都不给：与原来的握手来源校验一致。
	if !validOrigin(origin) {
		http.Error(w, "origin required", http.StatusForbidden)
		return
	}
	// 浏览器一次只发一个票据：body 限 4 KiB，也不许一直不写完。
	_ = http.NewResponseController(w).SetReadDeadline(time.Now().Add(10 * time.Second))
	var auth struct {
		Type   string `json:"type"`
		Ticket string `json:"ticket"`
		UserID string `json:"userId"`
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 4096))
	invalid := err != nil || json.Unmarshal(body, &auth) != nil || auth.Type != "auth" || auth.UserID == ""
	conn := ServeStream(w, r, origin)
	defer conn.Close()
	if invalid {
		a.noteSite(origin, "站点连上来但没发有效的登录票据")
		pairingStatus(conn, connectionStatus{Code: "login_invalid"})
		return
	}
	a.noteSite(origin, "收到站点配对请求")
	if !a.allowOrigin(origin) {
		pairingStatus(conn, connectionStatus{Code: "permission_required"})
		return
	}
	a.mu.Lock()
	var existing string
	for _, saved := range a.config.Servers {
		if saved.Origin == origin && saved.UserID == auth.UserID {
			existing, _ = unprotectToken(saved.Token)
		}
	}
	clientID := a.config.ClientID
	a.mu.Unlock()
	pairingStatus(conn, connectionStatus{Code: "authorizing"})
	proof, err := verifyLogin(origin, auth.Ticket, clientID, existing)
	if err != nil {
		if failure, ok := err.(*pairingError); ok {
			a.noteSite(origin, "配对失败："+failure.connectionStatus.Code)
			pairingStatus(conn, failure.connectionStatus)
		} else {
			a.noteSite(origin, "配对失败："+err.Error())
			pairingStatus(conn, connectionStatus{Code: "login_invalid"})
		}
		return
	}
	if proof.UserID != auth.UserID {
		a.noteSite(origin, "配对失败：用户不一致")
		pairingStatus(conn, connectionStatus{Code: "login_invalid"})
		return
	}
	saved, err := a.saveCredential(origin, proof)
	if err != nil {
		a.noteSite(origin, "配对失败：凭据保存")
		pairingStatus(conn, connectionStatus{Code: "credential_save"})
		return
	}
	connection := a.startConnection(saved, proof.DeviceToken)
	if connection == nil {
		a.noteSite(origin, "配对失败：权限不足")
		pairingStatus(conn, connectionStatus{Code: "permission_required"})
		return
	}
	a.noteSite(origin, "配对成功，连后端中")
	pairingStatus(conn, connectionStatus{Code: "backend_connecting"})
	deadline := time.NewTimer(20 * time.Second)
	defer deadline.Stop()
	for {
		a.mu.Lock()
		status, changed := connection.status, connection.changed
		a.mu.Unlock()
		if status.Code == "connected" {
			_ = conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
			_ = conn.WriteJSON(map[string]any{"type": "paired", "instance": proof.Instance, "userId": proof.UserID, "clientId": clientID, "connected": true})
			return
		}
		if status.Code != "backend_connecting" {
			pairingStatus(conn, status)
			return
		}
		select {
		case <-changed:
		case <-r.Context().Done():
			return
		case <-deadline.C:
			pairingStatus(conn, connectionStatus{Code: "backend_timeout"})
			return
		}
	}
}
func pairingStatus(conn *StreamWriter, status connectionStatus) {
	_ = conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
	_ = conn.WriteJSON(struct {
		Type string `json:"type"`
		connectionStatus
	}{Type: "status", connectionStatus: status})
}
func killRunnersBashJobs(runners []*jobRunner, timeout time.Duration) {
	stores := make([]*bashJobStore, 0, len(runners)+1)
	seen := make(map[*bashJobStore]struct{}, len(runners)+1)
	for _, runner := range runners {
		if runner == nil || runner.bash == nil {
			continue
		}
		if _, ok := seen[runner.bash]; !ok {
			seen[runner.bash] = struct{}{}
			stores = append(stores, runner.bash)
		}
	}
	if _, ok := seen[defaultBashJobs]; !ok {
		stores = append(stores, defaultBashJobs)
	}
	var wg sync.WaitGroup
	for _, store := range stores {
		wg.Add(1)
		go func(s *bashJobStore) {
			defer wg.Done()
			s.killAll(timeout)
		}(store)
	}
	done := make(chan struct{})
	go func() {
		wg.Wait()
		close(done)
	}()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case <-done:
	case <-timer.C:
	}
}

func execute(ctx context.Context, j job) map[string]any {
	return executeWithStore(ctx, j, defaultBashJobs)
}

func executeWithStore(ctx context.Context, j job, store *bashJobStore) map[string]any {
	if store == nil {
		store = defaultBashJobs
	}
	if j.Op == "exec" {
		var req execReq
		if json.Unmarshal(j.Args, &req) != nil || strings.TrimSpace(req.Command) == "" || len(req.Command) > 2<<20 {
			return failure("Invalid command")
		}
		return store.runCommand(ctx, req)
	}
	if j.Op == "exec_poll" {
		var raw struct {
			JobID             string  `json:"jobId"`
			Wait              *int    `json:"wait"`
			AfterOutputCursor *uint64 `json:"afterOutputCursor"`
		}
		if json.Unmarshal(j.Args, &raw) != nil || strings.TrimSpace(raw.JobID) == "" {
			return failure("jobId required")
		}
		wait := 30
		allowZero := false
		if raw.Wait != nil {
			wait = *raw.Wait
			allowZero = true
		}
		return store.pollWithOutput(raw.JobID, wait, allowZero, ctx, raw.AfterOutputCursor)
	}
	if j.Op == "exec_kill" {
		var req execPollReq
		if json.Unmarshal(j.Args, &req) != nil || strings.TrimSpace(req.JobID) == "" {
			return failure("jobId required")
		}
		return store.kill(req.JobID)
	}
	if j.Op == "exec_ack" {
		var req execAckReq
		if json.Unmarshal(j.Args, &req) != nil || strings.TrimSpace(req.JobID) == "" {
			return failure("jobId required")
		}
		return store.ack(req.JobID)
	}
	if j.Op == "exec_yield_now" {
		var req execYieldNowReq
		if json.Unmarshal(j.Args, &req) != nil || strings.TrimSpace(req.JobID) == "" {
			return failure("jobId required")
		}
		return map[string]any{"ok": true, "applied": store.yieldNow(req.JobID, req.GraceMs)}
	}
	if j.Op == "file" {
		var req fileReq
		if json.Unmarshal(j.Args, &req) != nil || req.Path == "" {
			return failure("path required")
		}
		return fileOperation(req)
	}
	if j.Op == "key" {
		var req keyReq
		if json.Unmarshal(j.Args, &req) != nil {
			return failure("Invalid key request")
		}
		return keyOperation(req)
	}
	if j.Op == "appuse" {
		// 只有客户端能操作真实桌面；空参数在 appuseExecute 里按未执行退回，不会静默成功。
		if len(j.Args) == 0 {
			return failure("appuse 缺少参数；本批次尚未执行")
		}
		return appuseExecute(j.Args)
	}
	return failure("Unknown operation")
}
func failure(message string) map[string]any { return map[string]any{"error": message} }

type execReq struct {
	Cwd        string `json:"cwd"`
	Command    string `json:"command"`
	Timeout    int    `json:"timeout"`
	YieldSecs  int    `json:"yieldSecs"`
	YieldMs    int    `json:"yieldMs"`
	JobID      string `json:"jobId"`
	Detach     bool   `json:"detach"`
	Background bool   `json:"background"`
}

func runCommand(parent context.Context, req execReq) map[string]any {
	return defaultBashJobs.runCommand(parent, req)
}

type fileReq struct {
	Op            string     `json:"op"`
	Cwd           string     `json:"cwd"`
	Path          string     `json:"path"`
	Content       string     `json:"content"`
	ExpectedHash  string     `json:"expectedHash"`
	Edits         []fileEdit `json:"edits"`
	Pattern       string     `json:"pattern"`
	Glob          string     `json:"glob"`
	Regex         bool       `json:"regex"`
	IgnoreCase    bool       `json:"ignoreCase"`
	Context       int        `json:"context"`
	MaxResults    int        `json:"maxResults"`
	RecordCatalog bool       `json:"recordCatalog"`
	MaxBytes      int        `json:"maxBytes"`
}
type fileEdit struct {
	OldText string `json:"oldText"`
	NewText string `json:"newText"`
}

func fileOperation(req fileReq) map[string]any {
	path := strings.TrimPrefix(strings.TrimSpace(req.Path), "@")
	if path == "~" || strings.HasPrefix(path, "~/") || strings.HasPrefix(path, "~\\") {
		home, err := os.UserHomeDir()
		if err != nil {
			return failure(err.Error())
		}
		path = filepath.Join(home, strings.TrimLeft(path[1:], "/\\"))
	}
	if !filepath.IsAbs(path) {
		path = filepath.Join(req.Cwd, path)
	}
	path, err := filepath.Abs(path)
	if err != nil {
		return failure(err.Error())
	}
	switch req.Op {
	case "stat":
		st, err := os.Stat(path)
		return map[string]any{"path": path, "isDir": err == nil && st.IsDir()}
	case "list":
		return listWorkspace(path)
	case "upload", "read_workspace":
		if req.Op == "read_workspace" && req.MaxBytes < 0 {
			return failure("Invalid workspace byte budget")
		}
		// Optional Polaris read: use the already selected root as the actual
		// filesystem capability, and reject escape lexically before target I/O.
		if req.Op == "read_workspace" && req.MaxBytes > 0 {
			root, err := filepath.Abs(req.Cwd)
			if err != nil {
				return failure(err.Error())
			}
			rel, err := filepath.Rel(root, path)
			if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
				return failure("File outside selected workspace")
			}
			workspace, err := os.OpenRoot(root)
			if err != nil {
				return failure(err.Error())
			}
			defer workspace.Close()
			st, err := workspace.Lstat(rel)
			if err != nil || !st.Mode().IsRegular() || req.MaxBytes > 2<<20 || st.Size() > int64(req.MaxBytes) {
				return failure("Regular bounded workspace file required")
			}
			f, err := workspace.Open(rel)
			if err != nil {
				return failure(err.Error())
			}
			defer f.Close()
			live, err := f.Stat()
			if err != nil || !live.Mode().IsRegular() || !os.SameFile(st, live) {
				return failure("Workspace file changed")
			}
			data, err := io.ReadAll(io.LimitReader(f, int64(req.MaxBytes)+1))
			if err != nil || len(data) > req.MaxBytes {
				return failure("Workspace file exceeds byte budget")
			}
			return map[string]any{"path": path, "content": base64.StdEncoding.EncodeToString(data)}
		}
		var workspace *os.Root
		if req.Op == "read_workspace" {
			workspace, err = os.OpenRoot(req.Cwd)
			if err != nil {
				return failure(err.Error())
			}
			defer workspace.Close()
		}
		root, err := filepath.EvalSymlinks(req.Cwd)
		if err != nil {
			return failure(err.Error())
		}
		root, err = filepath.Abs(root)
		if err != nil {
			return failure(err.Error())
		}
		file, err := filepath.EvalSymlinks(path)
		if err != nil {
			return failure(err.Error())
		}
		rel, err := filepath.Rel(root, file)
		st, statErr := os.Stat(file)
		if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) || statErr != nil || !st.Mode().IsRegular() {
			return failure("Only regular files within the working directory may be uploaded")
		}
		if req.Op == "upload" {
			return map[string]any{"path": file}
		}
		f, err := workspace.Open(rel)
		if err != nil {
			return failure(err.Error())
		}
		defer f.Close()
		st, err = f.Stat()
		if err != nil || !st.Mode().IsRegular() || st.Size() > 25<<20 {
			return failure("Regular workspace file required, max25MiB")
		}
		data, err := io.ReadAll(io.LimitReader(f, (25<<20)+1))
		if err != nil {
			return failure(err.Error())
		}
		if len(data) > 25<<20 {
			return failure("Workspace file exceeds25MiB")
		}
		return map[string]any{"path": file, "content": base64.StdEncoding.EncodeToString(data)}
	case "read":
		f, err := os.Open(path)
		if err != nil {
			return failure(err.Error())
		}
		defer f.Close()
		st, err := f.Stat()
		if err != nil {
			return failure(err.Error())
		}
		if !st.Mode().IsRegular() || st.Size() > 32<<20 {
			return failure("Regular file required, max32MiB")
		}
		data, err := io.ReadAll(io.LimitReader(f, (32<<20)+1))
		if err != nil {
			return failure(err.Error())
		}
		if len(data) > 32<<20 {
			return failure("File exceeds32MiB")
		}
		return map[string]any{"path": path, "content": base64.StdEncoding.EncodeToString(data)}
	case "sync_write":
		data, err := base64.StdEncoding.DecodeString(req.Content)
		if err != nil || len(data) > maxSyncFileSize {
			return failure("Invalid content or exceeds handoff limit")
		}
		written, err := writeWorkspace(req.Cwd, req.Path, data, req.ExpectedHash)
		if err != nil {
			return failure(err.Error())
		}
		return map[string]any{"path": written, "bytes": len(data)}
	case "write":
		data, err := base64.StdEncoding.DecodeString(req.Content)
		if err != nil || len(data) > 32<<20 {
			return failure("Invalid content or exceeds32MiB")
		}
		if err = writeAtomic(path, data); err != nil {
			return failure(err.Error())
		}
		return map[string]any{"path": path, "bytes": len(data)}
	case "edit":
		return editFile(path, req.Edits)
	case "glob":
		return globFiles(path, req.Pattern, req.MaxResults, req.RecordCatalog)
	case "grep":
		return grepFiles(path, req.Pattern, req.Glob, req.Regex, req.IgnoreCase, req.Context, req.MaxResults)
	}
	return failure("Unknown file operation")
}
func writeAtomic(path string, data []byte) error {
	mode := os.FileMode(0644)
	if st, err := os.Lstat(path); err == nil {
		if !st.Mode().IsRegular() {
			return fmt.Errorf("Regular file required")
		}
		mode = st.Mode().Perm()
	} else if !os.IsNotExist(err) {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(path), ".vega-edit-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if err = f.Chmod(mode); err == nil {
		_, err = f.Write(data)
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}
func must(err error) {
	if err != nil {
		panic(err)
	}
}
