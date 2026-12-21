import test from "node:test";
import assert from "node:assert/strict";
import { pickedForSource, frequencyForSchedule } from "../app/lib/sync-schedule-ui.js";

const allowed = ["products", "collections", "pages", "inventory"];

test("pickedForSource seeds from the source's schedule", () => {
  const schedules = [{ sourceShop: "a.myshopify.com", dataTypes: ["products", "collections", "pages", "inventory"] }];
  assert.deepEqual(pickedForSource(schedules, "a.myshopify.com", allowed), ["products", "collections", "pages", "inventory"]);
});

test("pickedForSource falls back to products without a schedule", () => {
  const schedules = [{ sourceShop: "a.myshopify.com", dataTypes: ["pages"] }];
  assert.deepEqual(pickedForSource(schedules, "b.myshopify.com", allowed), ["products"]);
  assert.deepEqual(pickedForSource([], "", allowed), ["products"]);
});

test("pickedForSource drops types the plan no longer allows", () => {
  const schedules = [{ sourceShop: "a.myshopify.com", dataTypes: ["pages", "translations"] }];
  assert.deepEqual(pickedForSource(schedules, "a.myshopify.com", allowed), ["pages"]);
  const onlyLocked = [{ sourceShop: "a.myshopify.com", dataTypes: ["translations"] }];
  assert.deepEqual(pickedForSource(onlyLocked, "a.myshopify.com", allowed), ["products"]);
});

test("frequencyForSchedule keeps an allowed saved frequency", () => {
  assert.equal(frequencyForSchedule({ frequency: "daily" }, ["daily", "weekly"]), "daily");
});

test("frequencyForSchedule falls back when the plan dropped the saved frequency", () => {
  assert.equal(frequencyForSchedule({ frequency: "daily" }, ["weekly"]), "weekly");
  assert.equal(frequencyForSchedule(null, ["weekly"]), "weekly");
  assert.equal(frequencyForSchedule(null, []), "daily");
});
