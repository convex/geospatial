import { convexTest } from "convex-test";
import { convexToJson } from "convex/values";
import { expect, test } from "vitest";
import { api } from "../_generated/api.js";
import type { Id } from "../_generated/dataModel.js";
import { SAMPLING_RATE } from "../lib/approximateCounter.js";
import { encodeTupleKey } from "../lib/tupleKey.js";
import { xxHash32 } from "../lib/xxhash.js";
import schema from "../schema.js";
import { filterCounterKey } from "../streams/filterKeyRange.js";
import { modules } from "../test.setup.js";

const options = { minLevel: 4, maxLevel: 16, levelMod: 2, maxCells: 8 };
const place = {
  key: "park",
  coordinates: { latitude: 0, longitude: 0 },
  sortKey: 1,
};

function sampledTag(id: Id<"points">) {
  for (let i = 0; i < 100_000; i++) {
    const tag = `tag-${i}`;
    if (xxHash32(id + filterCounterKey("tags", tag)) % SAMPLING_RATE === 0) {
      return tag;
    }
  }
  throw new Error("Could not find a sampled tag for this fixture");
}

test("six repeated values keep their array and create one sampled filter entry", async () => {
  // Fresh convex-test databases assign the same first point ID.
  const probe = convexTest(schema, modules);
  const id = await probe.run((ctx) =>
    ctx.db.insert("points", { ...place, filterKeys: {} }),
  );
  const tag = sampledTag(id);
  const key = filterCounterKey("tags", tag);
  const document = {
    ...place,
    filterKeys: { tags: Array<string>(6).fill(tag) },
  };
  const t = convexTest(schema, modules);
  await t.mutation(api.document.insert, { ...options, document });
  expect(await t.query(api.document.get, { key: place.key })).toEqual(document);
  await t.run(async (ctx) => {
    const rows = await ctx.db.query("pointsByFilterKey").collect();
    const counter = await ctx.db
      .query("approximateCounters")
      .withIndex("key", (q) => q.eq("key", key))
      .unique();
    expect({ entries: rows.length, sampledCount: counter?.count }).toEqual({
      entries: 1,
      sampledCount: 1,
    });
    expect(rows[0].filterValue).toBe(tag);
  });
  expect(
    await t.mutation(api.document.remove, { ...options, key: place.key }),
  ).toBe(true);
  await t.run(async (ctx) => {
    expect(await ctx.db.query("pointsByFilterKey").first()).toBeNull();
    expect(
      await ctx.db
        .query("approximateCounters")
        .withIndex("key", (q) => q.eq("key", key))
        .first(),
    ).toBeNull();
  });
});

test.each(["remove", "replace"] as const)(
  "%s a point with legacy duplicate filter entries",
  async (operation) => {
    const t = convexTest(schema, modules);
    await t.mutation(api.document.insert, {
      ...options,
      document: { ...place, filterKeys: {} },
    });
    const remainder = operation === "replace" ? 1 : 0;
    const key = await t.run(async (ctx) => {
      const point = (await ctx.db.query("points").unique())!;
      const tag = sampledTag(point._id);
      const tags = Array<string>(6).fill(tag);
      const tupleKey = encodeTupleKey(point.sortKey, point._id);
      // Older writers stored one posting and one sampled increment per occurrence.
      await ctx.db.patch("points", point._id, { filterKeys: { tags } });
      for (const filterValue of tags) {
        await ctx.db.insert("pointsByFilterKey", {
          filterKey: "tags",
          filterValue,
          tupleKey,
        });
      }
      const key = filterCounterKey("tags", tag);
      await ctx.db.insert("approximateCounters", {
        key,
        count: tags.length + remainder,
      });
      return key;
    });

    if (operation === "replace") {
      const document = { ...place, filterKeys: { category: "lake" } };
      await t.mutation(api.document.insert, { ...options, document });
      expect(await t.query(api.document.get, { key: place.key })).toEqual(
        document,
      );
    } else {
      expect(
        await t.mutation(api.document.remove, { ...options, key: place.key }),
      ).toBe(true);
      expect(await t.query(api.document.get, { key: place.key })).toBeNull();
    }
    await t.run(async (ctx) => {
      const rows = await ctx.db.query("pointsByFilterKey").collect();
      expect(rows.map((row) => row.filterValue)).toEqual(
        operation === "replace" ? ["lake"] : [],
      );
      const counter = await ctx.db
        .query("approximateCounters")
        .withIndex("key", (q) => q.eq("key", key))
        .unique();
      expect(counter?.count).toBe(remainder || undefined);
    });
  },
);

test("deduplicates typed filter values using Convex equality", async () => {
  const t = convexTest(schema, modules);
  const values = [1, 1n, "1", null, true, -0, 0, NaN];
  const tags = values.flatMap((value) => [value, value]);
  await t.mutation(api.document.insert, {
    ...options,
    document: { ...place, filterKeys: { tags } },
  });
  const entries = await t.run((ctx) =>
    ctx.db.query("pointsByFilterKey").collect(),
  );
  const actual = entries.map((entry) => convexToJson(entry.filterValue));
  expect(actual).toHaveLength(values.length);
  for (const value of values) {
    expect(actual).toContainEqual(convexToJson(value));
  }
  expect(
    await t.mutation(api.document.remove, { ...options, key: place.key }),
  ).toBe(true);
  const remaining = await t.run((ctx) =>
    ctx.db.query("pointsByFilterKey").first(),
  );
  expect(remaining).toBeNull();
});
