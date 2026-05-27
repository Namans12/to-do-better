const PERF_STORAGE_KEY = "nodes-todo-perf";
export const PERF_UPDATED_EVENT = "nodes-todo-perf-updated";
const MAX_SAMPLES = 20;

export type PerfMetricName =
  | "createGroup"
  | "createTodo"
  | "graphConnect"
  | "graphDrag";

type PerfStore = Partial<Record<PerfMetricName, number[]>>;

export type PerfMetricSummary = {
  count: number;
  lastMs: number;
  avgMs: number;
  maxMs: number;
};

export type PerfSummary = Partial<Record<PerfMetricName, PerfMetricSummary>>;

function readPerfStore(): PerfStore {
  try {
    const raw = localStorage.getItem(PERF_STORAGE_KEY);
    if (!raw) return {};
    return JSON.parse(raw) as PerfStore;
  } catch {
    return {};
  }
}

function writePerfStore(store: PerfStore) {
  localStorage.setItem(PERF_STORAGE_KEY, JSON.stringify(store));
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(PERF_UPDATED_EVENT));
  }
}

export function recordPerfMetric(name: PerfMetricName, durationMs: number) {
  const store = readPerfStore();
  const rounded = Math.round(durationMs * 10) / 10;
  const nextSamples = [...(store[name] ?? []), rounded].slice(-MAX_SAMPLES);
  writePerfStore({
    ...store,
    [name]: nextSamples,
  });
}

export async function measureAsync<T>(name: PerfMetricName, action: () => Promise<T>): Promise<T> {
  const start = performance.now();
  try {
    return await action();
  } finally {
    recordPerfMetric(name, performance.now() - start);
  }
}

export function readPerfSummary(): PerfSummary {
  const store = readPerfStore();
  const summary: PerfSummary = {};
  for (const [name, values] of Object.entries(store) as Array<[PerfMetricName, number[] | undefined]>) {
    if (!values || values.length === 0) continue;
    const total = values.reduce((sum, value) => sum + value, 0);
    summary[name] = {
      count: values.length,
      lastMs: values[values.length - 1] ?? 0,
      avgMs: Math.round((total / values.length) * 10) / 10,
      maxMs: Math.max(...values),
    };
  }
  return summary;
}
