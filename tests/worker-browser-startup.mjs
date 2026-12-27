import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

// Only polls idempotent startup discovery. Never restarts the browser, navigates
// the page, or replays worker operations/assertions. Use a fresh profile/port.
export async function startWorkerFixturePage(t, binary, args, timeoutMs = 20_000) {
  const dir = await mkdtemp(join(tmpdir(), 'vega-query-chromium-'));
  const child = spawn(binary, [...args, '--remote-debugging-port=0', '--user-data-dir=' + dir, 'about:blank'],
    { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let stderr = '', port = '', stopped = '', last = 'no DevTools endpoint';
  child.stderr.on('data', chunk => {
    stderr = (stderr + chunk.toString()).slice(-4000);
    port ||= stderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\/devtools\/browser\//)?.[1] || '';
  });
  const exited = new Promise(resolve => {
    child.once('error', error => { stopped = error.message; resolve(); });
    child.once('exit', (code, signal) => { stopped = 'exit ' + (signal || code); resolve(); });
  });
  t.after(async () => {
    try {
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        if (!await Promise.race([exited.then(() => true), sleep(2000, false, { ref: false })])) {
          child.kill('SIGKILL');
          await exited;
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  const deadline = Date.now() + timeoutMs;
  while (!stopped && Date.now() < deadline) {
    if (!port) {
      try {
        const data = await readFile(join(dir, 'DevToolsActivePort'), 'utf8');
        port ||= data.match(/^(\d+)\r?\n\/devtools\/browser\//)?.[1] || '';
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    if (port && !stopped) {
      const host = '127.0.0.1:' + port;
      try {
        const res = await fetch('http://' + host + '/json/list', { redirect: 'error',
          signal: AbortSignal.timeout(Math.max(1, Math.min(1000, deadline - Date.now()))) });
        if (!res.ok) throw Error('target list HTTP ' + res.status);
        const pages = await res.json();
        const ws = pages.find(x => x.type === 'page' && x.url === 'about:blank')?.webSocketDebuggerUrl;
        if (typeof ws === 'string' && ws.startsWith('ws://' + host + '/devtools/page/')) return ws;
        last = 'no initial page target';
      } catch (error) { last = error.message; }
    }
    if (!stopped) await sleep(75);
  }
  throw Error('Chromium fixture startup: ' + (stopped || 'timed out after ' + timeoutMs + 'ms') +
    ' (' + last + ')' + (stderr ? '\n' + stderr.trim() : ''));
}
