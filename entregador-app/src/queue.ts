export type Point = { lat: number; lng: number; accuracy_m: number | null; recorded_at: string };
export type SendResult = "ok" | "stop" | "retry";

export const BATCH_SIZE = 50;
export const MAX_QUEUE = 500;

/** Persistence behind the queue (a file in the app; memory in tests). */
export interface QueueStore {
  read(): Promise<Point[]>;
  write(points: Point[]): Promise<void>;
}

let store: QueueStore | null = null;
let flushing = false;
// Serializes read-modify-write cycles: the background task and the UI can both touch the queue.
let chain: Promise<unknown> = Promise.resolve();

export function setQueueStore(next: QueueStore) {
  store = next;
}

function locked<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn, fn);
  chain = run.catch(() => undefined);
  return run;
}

function db(): QueueStore {
  if (!store) throw new Error("queue store not set");
  return store;
}

const key = (p: Point) => `${p.recorded_at}|${p.lat}|${p.lng}`;

/** Appends points; when over MAX_QUEUE the oldest are dropped. */
export function enqueue(points: Point[]): Promise<void> {
  if (points.length === 0) return Promise.resolve();
  return locked(async () => {
    const all = [...(await db().read()), ...points];
    await db().write(all.length > MAX_QUEUE ? all.slice(all.length - MAX_QUEUE) : all);
  });
}

export function size(): Promise<number> {
  return locked(async () => (await db().read()).length);
}

export function clearQueue(): Promise<void> {
  return locked(() => db().write([]));
}

/**
 * Sends the queue in batches of 50, oldest first.
 * "ok" removes the batch and continues; "retry" keeps the queue and returns "retry";
 * "stop" clears the queue and returns "stop". A throwing sender counts as "retry".
 * `gapMs` waits between batches (the server rejects calls less than 3 s apart).
 */
export async function flush(
  send: (batch: Point[]) => Promise<SendResult>,
  options: { gapMs?: number } = {},
): Promise<SendResult> {
  if (flushing) return "retry";
  flushing = true;
  try {
    let first = true;
    for (;;) {
      const batch = (await locked(() => db().read())).slice(0, BATCH_SIZE);
      if (batch.length === 0) return "ok";
      if (!first && options.gapMs) await new Promise((r) => setTimeout(r, options.gapMs));
      first = false;
      let result: SendResult;
      try {
        result = await send(batch);
      } catch {
        result = "retry";
      }
      if (result === "stop") {
        await clearQueue();
        return "stop";
      }
      if (result === "retry") return "retry";
      const sent = new Set(batch.map(key));
      await locked(async () => db().write((await db().read()).filter((p) => !sent.has(key(p)))));
    }
  } finally {
    flushing = false;
  }
}
