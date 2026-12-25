// Read-only repair for the currently visible chat. Never wait for another
// outgoing message to recover a persisted reply when push is interrupted.
export function createChatTailProbe({ eligible, busy, probe, fastMs = 1500, idleMs = 20000 }) {
  let timer, due = 0, controller, failures = 0, unchanged = 0, urgent = false;
  function cancelTimer() { clearTimeout(timer); timer = undefined; due = 0; }
  function schedule(delay) {
    if (!eligible() || controller) return;
    const next = Date.now() + delay;
    if (timer && due <= next) return;
    cancelTimer();
    due = next;
    timer = setTimeout(run, delay);
  }
  async function run() {
    timer = undefined; due = 0;
    if (!eligible() || controller) return;
    const job = new AbortController();
    controller = job; urgent = false;
    try {
      const result = await probe(job.signal);
      if (controller !== job || job.signal.aborted) return;
      if (result === false) failures++;
      else { failures = 0; unchanged = result ? 0 : unchanged + 1; }
    } catch {
      if (controller !== job || job.signal.aborted) return;
      failures++;
    } finally {
      if (controller === job) {
        controller = undefined;
        const delay = urgent ? fastMs
          : failures ? Math.min(30000, 3000 * 2 ** Math.min(4, failures - 1))
            : busy() ? Math.min(5000, fastMs * (1 + unchanged)) : idleMs;
        schedule(delay);
      }
    }
  }
  return {
    start() { schedule(busy() ? fastMs : idleMs); },
    kick() { urgent = true; unchanged = 0; schedule(fastMs); },
    wake() { urgent = true; unchanged = 0; schedule(0); },
    pause() { cancelTimer(); controller?.abort(); controller = undefined; failures = unchanged = 0; urgent = false; },
  };
}

// A delayed HEAD can trail successfully applied SSE rows. Only comparison
// with the verified watermark *before that request began* proves rollback.
export function classifyChatHead(before, now, head) {
  const session = head.session.id;
  if (before.session !== now.session && now.session && now.session !== session) return "stale";
  if (before.session && before.session !== session) return "reset";
  if (before.session === session && (head.lastSeq < before.lastSeq || head.updateRev < before.updateRev)) return "reset";
  if (now.session === session && (head.lastSeq < now.lastSeq || head.updateRev < now.updateRev)) return "stale";
  return "current";
}
