let nextSeriesId = 1;

/** @internal Shared monotonic series identifier allocator across XY series types. */
export function allocateSeriesId(): number {
  return nextSeriesId++;
}
