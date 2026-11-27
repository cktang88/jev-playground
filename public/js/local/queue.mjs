// One queue for every in-browser model: loads and runs happen one at a time, so two local
// models never compete for GPU memory or bandwidth (and their latencies stay comparable).
let tail = Promise.resolve();

export function enqueue(job) {
  const run = tail.then(job);
  tail = run.catch(() => {});
  return run;
}
