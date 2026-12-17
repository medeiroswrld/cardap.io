import { PermissionsAndroid, Platform } from "react-native";
import * as Location from "expo-location";
import * as TaskManager from "expo-task-manager";
import { pushLocations } from "./api";
import { clearQueue, enqueue, flush, setQueueStore, type Point, type SendResult } from "./queue";
import { clearPairing, clearRunId, fileStore, getRunId, getToken, setRunId } from "./storage";

export const TASK = "fomeplay-location";
setQueueStore(fileStore);

export type TrackingMode = "background" | "foreground" | "none";

function toPoints(locations: Location.LocationObject[]): Point[] {
  return locations.map((l) => ({
    lat: l.coords.latitude,
    lng: l.coords.longitude,
    accuracy_m: l.coords.accuracy == null ? null : Math.round(l.coords.accuracy),
    recorded_at: new Date(l.timestamp).toISOString(),
  }));
}

/** Reads token and run from storage itself: it also runs headless, with no React state. */
async function send(batch: Point[]): Promise<SendResult> {
  const [token, runId] = await Promise.all([getToken(), getRunId()]);
  if (!token || !runId) return "stop";
  const { result, status } = await pushLocations(token, runId, batch);
  if (status === 401) await clearPairing();
  return result;
}

/** Enqueues new points, then tries to send everything. 3.1 s gap between batches: the server throttles at 3 s. */
export async function collectAndFlush(locations: Location.LocationObject[]) {
  await enqueue(toPoints(locations));
  const result = await flush(send, { gapMs: 3100 });
  if (result === "stop") await stopTracking(false);
}

TaskManager.defineTask(TASK, async ({ data, error }) => {
  if (error) return;
  const { locations } = (data ?? {}) as { locations?: Location.LocationObject[] };
  await collectAndFlush(locations ?? []);
});

let watch: Location.LocationSubscription | null = null;

/** Asks for location. Returns the best level granted; "background" needs "Permitir o tempo todo". */
export async function requestLocationPermissions(): Promise<TrackingMode> {
  const fg = await Location.requestForegroundPermissionsAsync();
  if (!fg.granted) return "none";
  const bg = await Location.requestBackgroundPermissionsAsync();
  return bg.granted ? "background" : "foreground";
}

/** Android 13+: without this the foreground-service notification is hidden. Returns false when denied. */
export async function requestNotificationPermission(): Promise<boolean> {
  if (Platform.OS !== "android" || Number(Platform.Version) < 33) return true;
  try {
    const res = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
    return res === PermissionsAndroid.RESULTS.GRANTED;
  } catch {
    return false; // never block the run on this
  }
}

/** Same as above without prompting (to resume after the app restarts). */
export async function currentPermissionMode(): Promise<TrackingMode> {
  const fg = await Location.getForegroundPermissionsAsync();
  if (!fg.granted) return "none";
  const bg = await Location.getBackgroundPermissionsAsync();
  return bg.granted ? "background" : "foreground";
}

export async function startTracking(runId: string, mode: Exclude<TrackingMode, "none"> = "background") {
  await setRunId(runId);
  if (mode === "background") {
    if (await Location.hasStartedLocationUpdatesAsync(TASK)) return;
    await Location.startLocationUpdatesAsync(TASK, {
      accuracy: Location.Accuracy.Balanced,
      timeInterval: 15000,
      distanceInterval: 50,
      pausesUpdatesAutomatically: false,
      foregroundService: {
        notificationTitle: "Fome Play: entrega em andamento",
        notificationBody: "Sua localização é enviada ao restaurante até terminar as entregas.",
      },
    });
    return;
  }
  // Foreground only: points flow while the app is open.
  if (watch) return;
  watch = await Location.watchPositionAsync(
    { accuracy: Location.Accuracy.Balanced, timeInterval: 15000, distanceInterval: 50 },
    (loc) => void collectAndFlush([loc]),
  );
}

export async function isTracking(): Promise<boolean> {
  return watch != null || (await Location.hasStartedLocationUpdatesAsync(TASK).catch(() => false));
}

/** Stops updates and removes the notification. `drain` tries one last send before clearing the run. */
export async function stopTracking(drain = true) {
  if (watch) {
    watch.remove();
    watch = null;
  }
  if (await Location.hasStartedLocationUpdatesAsync(TASK).catch(() => false)) {
    await Location.stopLocationUpdatesAsync(TASK).catch(() => undefined);
  }
  if (drain) {
    const r = await flush(send).catch(() => "retry" as SendResult);
    if (r === "retry") await clearQueue(); // run is over: stale points would be discarded by the server anyway
  }
  await clearRunId();
}
