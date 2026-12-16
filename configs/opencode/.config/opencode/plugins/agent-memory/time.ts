export const DAY_MS = 86_400_000;

// 2026-12-16
export const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

// 2026-12-16 13:42
export const isoMinute = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ");
