import { enqueue, flush, setQueueStore, size, MAX_QUEUE, type Point, type QueueStore } from "../queue";

function memoryStore(): QueueStore & { data: Point[] } {
  const s = {
    data: [] as Point[],
    async read() {
      return [...s.data];
    },
    async write(p: Point[]) {
      s.data = [...p];
    },
  };
  return s;
}

const pts = (n: number, from = 0): Point[] =>
  Array.from({ length: n }, (_, i) => ({
    lat: -23 + (from + i) / 1e5,
    lng: -46,
    accuracy_m: 10,
    recorded_at: new Date(1_700_000_000_000 + (from + i) * 1000).toISOString(),
  }));

let store: ReturnType<typeof memoryStore>;
beforeEach(() => {
  store = memoryStore();
  setQueueStore(store);
});

test("flush sends batches of 50", async () => {
  await enqueue(pts(120));
  const sizes: number[] = [];
  const result = await flush(async (b) => {
    sizes.push(b.length);
    return "ok";
  });
  expect(result).toBe("ok");
  expect(sizes).toEqual([50, 50, 20]);
  expect(await size()).toBe(0);
});

test("keeps queue on retry", async () => {
  await enqueue(pts(60));
  let calls = 0;
  const result = await flush(async () => {
    calls++;
    return calls === 1 ? "ok" : "retry";
  });
  expect(result).toBe("retry");
  expect(await size()).toBe(10);
  // a throwing sender is also a retry
  expect(await flush(async () => Promise.reject(new Error("offline")))).toBe("retry");
  expect(await size()).toBe(10);
});

test("clears on stop", async () => {
  await enqueue(pts(75));
  const result = await flush(async () => "stop");
  expect(result).toBe("stop");
  expect(await size()).toBe(0);
});

test("caps the queue dropping the oldest points", async () => {
  await enqueue(pts(MAX_QUEUE));
  await enqueue(pts(10, MAX_QUEUE));
  expect(await size()).toBe(MAX_QUEUE);
  expect(store.data[0].recorded_at).toBe(pts(1, 10)[0].recorded_at);
  expect(store.data[MAX_QUEUE - 1].recorded_at).toBe(pts(1, MAX_QUEUE + 9)[0].recorded_at);
});

test("points enqueued during a flush are kept", async () => {
  await enqueue(pts(5));
  let calls = 0;
  await flush(async () => {
    if (calls++ === 0) await enqueue(pts(2, 100));
    return calls === 1 ? "ok" : "retry";
  });
  expect(await size()).toBe(2);
});
