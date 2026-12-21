const dataInvalidators = new WeakMap<object, () => void>();
const autoFitInvalidators = new WeakMap<object, () => void>();

export interface AxisAutoFitInternals {
  hasPixelScrollMarginsConfigured(): boolean;
  updateAutoFromRender(): void;
  reapplyPixelLengthAutoFit(hadPendingFit: boolean): void;
}

const axisAutoFitMap = new WeakMap<object, AxisAutoFitInternals>();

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

/** @internal Register a chart's render-time auto-fit invalidator without extending public APIs. */
export function registerAutoFitInvalidator(host: object, invalidate: () => void): void {
  autoFitInvalidators.set(host, invalidate);
}

/** @internal Notify a chart of an automatic interval update already absorbed by the active render frame. */
export function invalidateChartAutoFit(host: { invalidate(): void }): void {
  const invalidate = autoFitInvalidators.get(host);
  if (invalidate) invalidate();
  else host.invalidate();
}

/** @internal Register internal axis auto-fit helpers without extending public Axis APIs. */
export function registerAxisAutoFitInternals(axis: object, internals: AxisAutoFitInternals): void {
  axisAutoFitMap.set(axis, internals);
}

/** @internal Read internal axis auto-fit helpers registered by Axis constructor. */
export function axisAutoFitInternals(axis: object): AxisAutoFitInternals | undefined {
  return axisAutoFitMap.get(axis);
}
