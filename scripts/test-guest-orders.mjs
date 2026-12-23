import { test } from "node:test";
import assert from "node:assert/strict";
import { loader } from "./lib/ts-loader.mjs";

const load = loader();
const { loadGuestOrders } = load("src/lib/guest-orders.ts");
const { copyText } = load("src/lib/copy-text.ts");
const { ApiRequestError } = load("src/lib/client-api.ts");

const answer = (statuses) => async (id) => {
  if (statuses[id]) throw new ApiRequestError(`erro ${statuses[id]}`, statuses[id]);
  return { id };
};

test("an order from an older visit leaves the list instead of hiding the current one", async () => {
  // Orders are only readable by the guest session that placed them (12 h); older ones answer 404.
  assert.deepEqual(await loadGuestOrders(["novo", "velho", "outro"], answer({ velho: 404 })), {
    orders: [{ id: "novo" }, { id: "outro" }],
    gone: ["velho"],
  });
  assert.deepEqual(await loadGuestOrders(["velho"], answer({ velho: 404 })), { orders: [], gone: ["velho"] });
});

test("any other failure still reaches the customer", async () => {
  await assert.rejects(loadGuestOrders(["a", "b"], answer({ b: 500 })), /erro 500/);
  await assert.rejects(loadGuestOrders(["a"], answer({ a: 401 })), /erro 401/);
  await assert.rejects(
    loadGuestOrders(["a"], async () => {
      throw new TypeError("Failed to fetch");
    }),
    /Failed to fetch/,
  );
});

// Runs copyText with a fake browser; returns the answer and what happened to the visible field.
async function copyIn({ clipboard, execCommand }) {
  const steps = [];
  const field = {
    focus: () => steps.push("focus"),
    select: () => steps.push("select"),
    setSelectionRange: (from, to) => steps.push(`${from}-${to}`),
  };
  const saved = ["navigator", "document"].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  Object.defineProperty(globalThis, "navigator", { value: { clipboard }, configurable: true });
  Object.defineProperty(globalThis, "document", { value: { execCommand }, configurable: true });
  try {
    return { copied: await copyText("00020126", field), steps };
  } finally {
    for (const [name, descriptor] of saved)
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
  }
}

test("copying uses the clipboard when the browser allows it", async () => {
  const written = [];
  const clipboard = { writeText: async (text) => void written.push(text) };
  assert.deepEqual(await copyIn({ clipboard, execCommand: () => assert.fail("not needed") }), { copied: true, steps: [] });
  assert.deepEqual(written, ["00020126"]);
});

test("in-app browsers without clipboard still copy, or leave the code selected and say so", async () => {
  const selected = ["focus", "select", "0-8"];
  assert.deepEqual(await copyIn({ clipboard: undefined, execCommand: () => true }), { copied: true, steps: selected });
  const refused = { writeText: async () => Promise.reject(new Error("NotAllowedError")) };
  assert.deepEqual(await copyIn({ clipboard: refused, execCommand: () => true }), { copied: true, steps: selected });
  assert.deepEqual(await copyIn({ clipboard: refused, execCommand: () => false }), { copied: false, steps: selected });
  assert.deepEqual(
    await copyIn({
      clipboard: undefined,
      execCommand: () => {
        throw new Error("unsupported");
      },
    }),
    { copied: false, steps: selected },
  );
});
