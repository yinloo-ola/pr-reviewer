export function createSerialQueue(): <T>(task: () => Promise<T>) => Promise<T> {
  let lastTask: Promise<unknown> = Promise.resolve();
  return (task) => {
    const run = lastTask.then(task);
    // A failed task must not block the ones queued after it.
    lastTask = run.catch(() => undefined);
    return run;
  };
}
