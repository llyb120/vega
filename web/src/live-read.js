// A refresh signal invalidates the snapshot, not the useful response already in flight.
// Apply that response first, then do one trailing read with the newest cursor. A different
// resource (or disposal) cancels immediately. Only for replaceable reads and monotonic acknowledgements.
export function liveRead(read) {
  let active;
  function cancel() {
    const old = active;
    active = undefined;
    old?.controller.abort();
  }
  function request(key, ...args) {
    if (active && active.key === key) {
      active.next = args;
      return active.promise;
    }
    cancel();
    const job = { key, controller: new AbortController(), next: args };
    active = job;
    job.promise = Promise.resolve().then(async () => {
      try {
        let result;
        while (active === job && job.next) {
          const params = job.next;
          job.next = null;
          try { result = await read(job.controller.signal, ...params); }
          catch (error) {
            if (active !== job) return;
            if (!job.next) throw error;
          }
        }
        return result;
      } finally {
        if (active === job) active = undefined;
      }
    });
    return job.promise;
  }
  request.cancel = cancel;
  return request;
}

// Keep retries bounded. A new event or a successful read starts a fresh budget.
export function retryRead(run, canRun) {
  let timer, failures = 0;
  function reset() { clearTimeout(timer); timer = undefined; failures = 0; }
  function failed(error) {
    if (error?.aborted || !(error?.network || [502, 503, 504].includes(error?.status))) return;
    if (timer || failures >= 3) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (canRun()) run();
    }, [700, 1800, 4500][failures++]);
  }
  return { failed, reset };
}
