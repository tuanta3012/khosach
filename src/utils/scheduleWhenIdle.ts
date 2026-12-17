export function scheduleWhenIdle(
  isBusy: () => boolean,
  run: () => void,
  delayMs = 1800,
): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let cancelled = false;

  const schedule = () => {
    if (cancelled) return;
    timer = setTimeout(() => {
      timer = null;
      if (cancelled) return;
      if (isBusy()) {
        schedule();
        return;
      }
      run();
    }, delayMs);
  };

  schedule();
  return () => {
    cancelled = true;
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
}
