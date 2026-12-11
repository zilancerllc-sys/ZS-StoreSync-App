import { test } from "node:test";
import assert from "node:assert/strict";
import { channelPlan } from "../app/lib/channel-mirror.js";

const target = [
  { id: "p1", name: "Online Store" },
  { id: "p2", name: "Point of Sale" },
  { id: "p3", name: "Shop" },
  { id: "p4", name: "Google & YouTube" },
];

test("an item only on the Online Store comes off the other channels", () => {
  assert.deepEqual(channelPlan(["Online Store"], target), { publish: ["p1"], unpublish: ["p2", "p3", "p4"] });
});

test("an unpublished source item is taken off every channel", () => {
  assert.deepEqual(channelPlan([], target), { publish: [], unpublish: ["p1", "p2", "p3", "p4"] });
});

test("names match case-insensitively and unknown source channels are ignored", () => {
  assert.deepEqual(channelPlan(["online store", "shop", "Facebook"], target), { publish: ["p1", "p3"], unpublish: ["p2", "p4"] });
});
