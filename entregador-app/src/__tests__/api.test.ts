jest.mock("expo-constants", () => ({ __esModule: true, default: { expoConfig: { extra: {} } } }));
import { statusToResult } from "../api";

test("maps HTTP status to the queue decision", () => {
  expect(statusToResult(200)).toBe("ok");
  expect(statusToResult(409)).toBe("stop");
  expect(statusToResult(403)).toBe("stop");
  expect(statusToResult(401)).toBe("stop");
  expect(statusToResult(429)).toBe("retry");
  expect(statusToResult(503)).toBe("retry");
  expect(statusToResult(0)).toBe("retry");
});
