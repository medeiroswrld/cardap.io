import * as SecureStore from "expo-secure-store";
import { File, Paths } from "expo-file-system";
import type { Point, QueueStore } from "./queue";

// The token lives only in the secure store. The run id is not secret but the headless task reads it too.
const TOKEN = "courier_token";
const RUN = "courier_run_id";

export const getToken = () => SecureStore.getItemAsync(TOKEN);
export const setToken = (t: string) => SecureStore.setItemAsync(TOKEN, t);
export const getRunId = () => SecureStore.getItemAsync(RUN);
export const setRunId = (id: string) => SecureStore.setItemAsync(RUN, id);
export const clearRunId = () => SecureStore.deleteItemAsync(RUN);

type Listener = () => void;
const revokedListeners = new Set<Listener>();
export const onRevoked = (fn: Listener) => {
  revokedListeners.add(fn);
  return () => void revokedListeners.delete(fn);
};

/** Drops the pairing (token revoked by the restaurant, or the user unpaired). */
export async function clearPairing(notify = true) {
  await SecureStore.deleteItemAsync(TOKEN);
  await SecureStore.deleteItemAsync(RUN);
  await fileStore.write([]);
  if (notify) revokedListeners.forEach((fn) => fn());
}

// The location queue is a JSON file so points survive the process being killed.
const queueFile = () => new File(Paths.document, "location-queue.json");

export const fileStore: QueueStore = {
  async read() {
    try {
      const f = queueFile();
      if (!f.exists) return [];
      const parsed: unknown = JSON.parse(await f.text());
      return Array.isArray(parsed) ? (parsed as Point[]) : [];
    } catch {
      return [];
    }
  },
  async write(points) {
    const f = queueFile();
    if (!f.exists) f.create();
    await f.write(JSON.stringify(points));
  },
};
