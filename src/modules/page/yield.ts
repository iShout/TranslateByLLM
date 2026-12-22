/** Yield CPU time even in a background tab, where animation frames may never fire. */
export async function yieldToPage(document: Document, visual = false): Promise<void> {
  const view = document.defaultView;
  if (visual && view?.requestAnimationFrame && !document.hidden) {
    await new Promise<void>((resolve) => {
      const frame = view.requestAnimationFrame(() => {
        view.clearTimeout(timeout);
        resolve();
      });
      const timeout = view.setTimeout(() => {
        view.cancelAnimationFrame(frame);
        resolve();
      }, 50);
    });
    return;
  }

  const scheduler = (globalThis as typeof globalThis & { scheduler?: { yield?: () => Promise<void> } }).scheduler;
  if (scheduler?.yield) await scheduler.yield();
  else await new Promise<void>((resolve) => setTimeout(resolve, 0));
}
