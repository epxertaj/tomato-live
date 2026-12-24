// Lets the single-process deployment stop polling the database when nobody is using it,
// so serverless Postgres can suspend. 0 (default) disables the pause.
const IDLE_MS = Number(process.env.WORKER_IDLE_AFTER_SEC ?? 0) * 1000;
let last = Date.now();

export function markActivity(url: string): void {
  if (!url.startsWith("/health")) last = Date.now();
}

export function isIdle(): boolean {
  return IDLE_MS > 0 && Date.now() - last > IDLE_MS;
}
