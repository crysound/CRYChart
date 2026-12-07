const dataInvalidators = new WeakMap<object, () => void>();

/** @internal Register a chart's data-only frame scheduler without extending public APIs. */
export function registerDataInvalidator(host: object, schedule: () => void): void {
  dataInvalidators.set(host, schedule);
}

/** @internal Schedule a render frame for pure data changes without invalidating cached static layers. */
export function invalidateChartData(host: { invalidate(): void }): void {
  const schedule = dataInvalidators.get(host);
  if (schedule) schedule();
  else host.invalidate();
}
