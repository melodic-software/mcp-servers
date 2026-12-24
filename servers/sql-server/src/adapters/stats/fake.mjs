export function createFakeStatsSink() {
  const metrics = [];
  return { metrics, record: (metric) => metrics.push(metric) };
}
