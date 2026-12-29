package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"os"
	"sync"
	"time"
)

const (
	bashPostExitTTL        = 15 * time.Minute
	earlyYieldTTL          = 60 * time.Second
	earlyYieldMaxSize      = 256
	defaultBackgroundYield = 200 * time.Millisecond
)

type execPollReq struct {
	JobID string `json:"jobId"`
	Wait  int    `json:"wait"`
}

type execAckReq struct {
	JobID string `json:"jobId"`
}

type execYieldNowReq struct {
	JobID   string `json:"jobId"`
	GraceMs int    `json:"graceMs"`
}

type earlyYieldHint struct {
	graceMs   int
	expiresAt time.Time
}

type bashJob struct {
	id       string
	proc     managedProcess
	cancel   context.CancelFunc
	output   *limitedOutput
	done     chan struct{}
	mu       sync.Mutex
	finished bool
	result   map[string]any
	gcTimer  *time.Timer // guarded by owning bashJobStore.mu
}

type bashJobStore struct {
	mu              sync.Mutex
	jobs            map[string]*bashJob
	inflightYield   map[string]chan int
	earlyYieldHints map[string]earlyYieldHint
	postExitTTL     time.Duration
	earlyHintTTL    time.Duration
}

func newBashJobStore() *bashJobStore {
	return &bashJobStore{
		jobs:            make(map[string]*bashJob),
		inflightYield:   make(map[string]chan int),
		earlyYieldHints: make(map[string]earlyYieldHint),
	}
}

var defaultBashJobs = newBashJobStore()

func newJobID() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return hex.EncodeToString([]byte(time.Now().Format("150405.000000000")))
	}
	return hex.EncodeToString(b[:])
}

func (s *bashJobStore) count() int {
	if s == nil {
		return 0
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.jobs)
}

func (s *bashJobStore) lookup(id string) *bashJob {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.jobs[id]
}

func (s *bashJobStore) removeIfMatch(id string, expected *bashJob) bool {
	if s == nil {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	job, ok := s.jobs[id]
	if !ok {
		return false
	}
	if expected != nil && job != expected {
		return false
	}
	if job.gcTimer != nil {
		job.gcTimer.Stop()
		job.gcTimer = nil
	}
	delete(s.jobs, id)
	return true
}

func (s *bashJobStore) pruneEarlyHintsLocked(now time.Time) {
	for id, hint := range s.earlyYieldHints {
		if !hint.expiresAt.After(now) {
			delete(s.earlyYieldHints, id)
		}
	}
	for len(s.earlyYieldHints) >= earlyYieldMaxSize {
		var oldestID string
		var oldestExp time.Time
		for id, hint := range s.earlyYieldHints {
			if oldestID == "" || hint.expiresAt.Before(oldestExp) {
				oldestID = id
				oldestExp = hint.expiresAt
			}
		}
		if oldestID == "" {
			break
		}
		delete(s.earlyYieldHints, oldestID)
	}
}

func (s *bashJobStore) registerInflightYield(id string) (chan int, int, bool) {
	ch := make(chan int, 1)
	now := time.Now()
	s.mu.Lock()
	defer s.mu.Unlock()
	s.inflightYield[id] = ch
	hint, ok := s.earlyYieldHints[id]
	if ok {
		delete(s.earlyYieldHints, id)
		if hint.expiresAt.After(now) {
			return ch, hint.graceMs, true
		}
	}
	return ch, 0, false
}

func (s *bashJobStore) unregisterInflightYield(id string, ch chan int) {
	s.mu.Lock()
	if s.inflightYield[id] == ch {
		delete(s.inflightYield, id)
	}
	s.mu.Unlock()
}

func (s *bashJobStore) yieldNow(id string, graceMs int) bool {
	if s == nil || id == "" {
		return false
	}
	if graceMs < 0 {
		graceMs = 0
	}
	now := time.Now()
	s.mu.Lock()
	defer s.mu.Unlock()

	if ch, ok := s.inflightYield[id]; ok {
		select {
		case prev := <-ch:
			if prev < graceMs {
				graceMs = prev
			}
		default:
		}
		select {
		case ch <- graceMs:
		default:
		}
		return true
	}
	if _, alreadyBackground := s.jobs[id]; alreadyBackground {
		return false
	}
	// Lane 0 exec_yield_now arrived ahead of data-lane exec: record a bounded-TTL tombstone.
	s.pruneEarlyHintsLocked(now)
	ttl := s.earlyHintTTL
	if ttl <= 0 {
		ttl = earlyYieldTTL
	}
	if existing, ok := s.earlyYieldHints[id]; ok && existing.expiresAt.After(now) && existing.graceMs < graceMs {
		graceMs = existing.graceMs
	}
	s.earlyYieldHints[id] = earlyYieldHint{graceMs: graceMs, expiresAt: now.Add(ttl)}
	return true
}

func (s *bashJobStore) killAll(timeout time.Duration) {
	if s == nil {
		return
	}
	s.mu.Lock()
	jobs := make([]*bashJob, 0, len(s.jobs))
	for _, job := range s.jobs {
		if job.gcTimer != nil {
			job.gcTimer.Stop()
			job.gcTimer = nil
		}
		jobs = append(jobs, job)
	}
	s.jobs = make(map[string]*bashJob)
	s.mu.Unlock()

	if len(jobs) == 0 {
		return
	}
	for _, job := range jobs {
		job.cancel()
	}
	if timeout <= 0 {
		return
	}
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	for _, job := range jobs {
		select {
		case <-job.done:
		case <-timer.C:
			return
		}
	}
}

func shouldYieldCommand(req execReq) bool {
	return req.Background || req.YieldMs > 0 || req.YieldSecs >= 1
}

func initialYieldDuration(req execReq) time.Duration {
	if req.YieldMs > 0 {
		return time.Duration(req.YieldMs) * time.Millisecond
	}
	if req.Background {
		return defaultBackgroundYield
	}
	if req.YieldSecs >= 1 {
		return time.Duration(req.YieldSecs) * time.Second
	}
	return 0
}

func processResult(jobID string, output *limitedOutput, exitCode int, err error, cancelled bool) map[string]any {
	code := exitCode
	message := ""
	if err != nil {
		code = -1
		message = err.Error()
	}
	if cancelled {
		code = -1
		message = "Cancelled/timeout"
	}
	text, truncated := output.Snapshot()
	res := map[string]any{
		"output":    text,
		"truncated": truncated,
		"exitCode":  code,
		"error":     message,
	}
	if jobID != "" {
		res["running"] = false
		res["jobId"] = jobID
	}
	return res
}

func copyJobResult(job *bashJob) map[string]any {
	job.mu.Lock()
	src := job.result
	job.mu.Unlock()
	copied := make(map[string]any, len(src))
	for k, v := range src {
		copied[k] = v
	}
	return copied
}

func startShellProcess(ctx context.Context, req execReq) (managedProcess, *limitedOutput, func(), error) {
	output := &limitedOutput{}
	spec := shellProcessSpec(req, output)
	proc, err := startManagedProcess(spec)
	if err != nil {
		return nil, nil, nil, err
	}
	stopWatch := context.AfterFunc(ctx, func() { _ = proc.Kill() })
	return proc, output, func() { stopWatch() }, nil
}

type waitOutcome struct {
	exitCode int
	err      error
}

func (s *bashJobStore) runCommand(parent context.Context, req execReq) map[string]any {
	if message := commandPolicyError(req.Command); message != "" {
		return failure(message)
	}
	if req.Timeout < 1 || req.Timeout > 600 {
		return failure("Invalid timeout")
	}
	st, err := os.Stat(req.Cwd)
	if err != nil || !st.IsDir() {
		return failure("cwd must be an existing directory on this machine")
	}
	if parent.Err() != nil {
		return processResult("", &limitedOutput{}, -1, nil, true)
	}
	if shouldYieldCommand(req) {
		return s.runCommandYield(parent, req)
	}
	ctx, cancel := context.WithTimeout(parent, time.Duration(req.Timeout)*time.Second)
	defer cancel()
	proc, output, stopWatch, err := startShellProcess(ctx, req)
	if err != nil {
		return failure(err.Error())
	}
	exitCode, waitErr := proc.Wait()
	stopWatch()
	_ = proc.Close()
	return processResult("", output, exitCode, waitErr, ctx.Err() != nil)
}

func (s *bashJobStore) runCommandYield(parent context.Context, req execReq) map[string]any {
	if parent.Err() != nil {
		return processResult("", &limitedOutput{}, -1, nil, true)
	}
	id := req.JobID
	if id == "" {
		id = newJobID()
	}
	yield := initialYieldDuration(req)
	yieldCh, earlyGrace, hasEarly := s.registerInflightYield(id)
	if hasEarly {
		grace := time.Duration(earlyGrace) * time.Millisecond
		if grace < 0 {
			grace = 0
		}
		if grace < yield {
			yield = grace
		}
	}

	processCtx, stop := context.WithCancel(context.Background())
	deadline := time.AfterFunc(time.Duration(req.Timeout)*time.Second, stop)
	proc, output, stopWatch, err := startShellProcess(processCtx, req)
	if err != nil {
		s.unregisterInflightYield(id, yieldCh)
		deadline.Stop()
		stop()
		return failure(err.Error())
	}

	finished := make(chan waitOutcome, 1)
	go func() {
		code, waitErr := proc.Wait()
		deadline.Stop()
		stopWatch()
		_ = proc.Close()
		finished <- waitOutcome{exitCode: code, err: waitErr}
	}()

	yieldDeadline := time.Now().Add(yield)
	timer := time.NewTimer(yield)
	defer timer.Stop()

	for {
		select {
		case outcome := <-finished:
			s.unregisterInflightYield(id, yieldCh)
			deadline.Stop()
			stop()
			return processResult("", output, outcome.exitCode, outcome.err, processCtx.Err() != nil || parent.Err() != nil)
		case <-parent.Done():
			s.unregisterInflightYield(id, yieldCh)
			deadline.Stop()
			stop()
			_ = proc.Kill()
			outcome := <-finished
			return processResult("", output, outcome.exitCode, outcome.err, true)
		case graceMs := <-yieldCh:
			if graceMs < 0 {
				graceMs = 0
			}
			newDeadline := time.Now().Add(time.Duration(graceMs) * time.Millisecond)
			if newDeadline.Before(yieldDeadline) {
				yieldDeadline = newDeadline
				if !timer.Stop() {
					select {
					case <-timer.C:
					default:
					}
				}
				remaining := time.Until(yieldDeadline)
				if remaining <= 0 {
					return s.promoteToBackground(id, yieldCh, proc, output, processCtx, stop, deadline, finished)
				}
				timer.Reset(remaining)
			}
		case <-timer.C:
			return s.promoteToBackground(id, yieldCh, proc, output, processCtx, stop, deadline, finished)
		}
	}
}

func (s *bashJobStore) promoteToBackground(
	id string,
	yieldCh chan int,
	proc managedProcess,
	output *limitedOutput,
	processCtx context.Context,
	stop context.CancelFunc,
	deadline *time.Timer,
	finished <-chan waitOutcome,
) map[string]any {
	// If the process finished right as the yield timer expired, return synchronously.
	select {
	case outcome := <-finished:
		s.unregisterInflightYield(id, yieldCh)
		deadline.Stop()
		stop()
		return processResult("", output, outcome.exitCode, outcome.err, processCtx.Err() != nil)
	default:
	}

	job := &bashJob{
		id:   id,
		proc: proc,
		cancel: func() {
			deadline.Stop()
			stop()
			_ = proc.Kill()
		},
		output: output,
		done:   make(chan struct{}),
	}

	// Atomically move from inflightYield to registered jobs so exec_yield_now cannot race the transition.
	s.mu.Lock()
	if s.inflightYield[id] == yieldCh {
		delete(s.inflightYield, id)
	}
	s.jobs[id] = job
	s.mu.Unlock()

	go func() {
		outcome := <-finished
		deadline.Stop()
		res := processResult(id, output, outcome.exitCode, outcome.err, processCtx.Err() != nil)
		stop()

		job.mu.Lock()
		job.result = res
		job.finished = true
		job.mu.Unlock()
		close(job.done)

		s.mu.Lock()
		if s.jobs[id] == job {
			ttl := s.postExitTTL
			if ttl <= 0 {
				ttl = bashPostExitTTL
			}
			job.gcTimer = time.AfterFunc(ttl, func() {
				s.removeIfMatch(id, job)
			})
		}
		s.mu.Unlock()
	}()

	return runningTail(job)
}

func (s *bashJobStore) poll(req execPollReq, parent context.Context) map[string]any {
	return s.pollWithWait(req.JobID, req.Wait, false, parent)
}

func (s *bashJobStore) pollWithWait(jobID string, wait int, allowZero bool, parent context.Context) map[string]any {
	return s.pollWithOutput(jobID, wait, allowZero, parent, nil)
}
func (s *bashJobStore) pollWithOutput(jobID string, wait int, allowZero bool, parent context.Context, after *uint64) map[string]any {
	job := s.lookup(jobID)
	if job == nil {
		return failure("没有后台任务 " + jobID + "：可能已结束并被清理")
	}
	select {
	case <-job.done:
		// Idempotent poll: keep finished job until explicit exec_ack or 15-minute post-exit GC TTL.
		return copyJobResult(job)
	default:
	}
	if allowZero && wait == 0 {
		return runningTail(job)
	}
	if wait < 1 {
		wait = 30
	}
	if wait > 600 {
		wait = 600
	}
	timer := time.NewTimer(time.Duration(wait) * time.Second)
	defer timer.Stop()
	var changed <-chan struct{}
	if after != nil {
		// Compare and arm under the same output lock. Missing cursor preserves legacy semantics.
		ready, watch := job.output.watchAfter(*after)
		changed = watch
		if ready {
			ch := make(chan struct{})
			close(ch)
			changed = ch
		}
	}
	select {
	case <-job.done:
		return copyJobResult(job)
	case <-parent.Done():
	case <-timer.C:
	case <-changed:
		// Coalesce written bursts at the source, not by sleeping between network calls.
		// Terminal/cancellation/deadline always interrupt the coalescing window.
		coalesce := time.NewTimer(250 * time.Millisecond)
		defer coalesce.Stop()
		select {
		case <-job.done:
			return copyJobResult(job)
		case <-parent.Done():
		case <-timer.C:
		case <-coalesce.C:
		}
	}
	select {
	case <-job.done:
		return copyJobResult(job)
	default:
		return runningTail(job)
	}
}

func (s *bashJobStore) ack(id string) map[string]any {
	if s == nil {
		return map[string]any{"ok": true, "removed": false}
	}
	s.mu.Lock()
	job := s.jobs[id]
	if job == nil {
		s.mu.Unlock()
		return map[string]any{"ok": true, "removed": false}
	}
	job.mu.Lock()
	finished := job.finished
	job.mu.Unlock()
	if !finished {
		s.mu.Unlock()
		return map[string]any{"ok": false, "removed": false, "running": true, "error": "job still running"}
	}
	if job.gcTimer != nil {
		job.gcTimer.Stop()
		job.gcTimer = nil
	}
	delete(s.jobs, id)
	s.mu.Unlock()
	return map[string]any{"ok": true, "removed": true}
}

func (s *bashJobStore) kill(id string) map[string]any {
	job := s.lookup(id)
	if job == nil {
		return map[string]any{
			"running":     false,
			"exitCode":    -1,
			"alreadyGone": true,
			"output":      "",
			"truncated":   false,
			"error":       "",
		}
	}
	job.cancel()
	timer := time.NewTimer(3 * time.Second)
	defer timer.Stop()
	select {
	case <-job.done:
		result := copyJobResult(job)
		s.removeIfMatch(id, job)
		return result
	case <-timer.C:
		return runningTail(job)
	}
}

func runningTail(job *bashJob) map[string]any {
	text, truncated, cursor := job.output.snapshotWithCursor()
	return map[string]any{"running": true, "jobId": job.id, "output": text, "truncated": truncated, "outputCursor": cursor, "error": ""}
}

// Package-level helpers operate on defaultBashJobs for standalone callers and unit tests.
func runCommandYield(parent context.Context, req execReq) map[string]any {
	return defaultBashJobs.runCommandYield(parent, req)
}

func pollBashJob(req execPollReq, parent context.Context) map[string]any {
	return defaultBashJobs.poll(req, parent)
}

func ackBashJob(id string) map[string]any {
	return defaultBashJobs.ack(id)
}

func yieldNowBashJob(id string, graceMs int) map[string]any {
	return map[string]any{"ok": true, "applied": defaultBashJobs.yieldNow(id, graceMs)}
}

func killBashJob(id string) map[string]any {
	return defaultBashJobs.kill(id)
}

func killAllBashJobs() {
	defaultBashJobs.killAll(2 * time.Second)
}
