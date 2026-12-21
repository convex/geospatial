import { convexToJson, v } from "convex/values";
import { mutation, query, type MutationCtx } from "./_generated/server.js";
import { point, primitive, type Point, type Primitive } from "./types.js";
import { encodeTupleKey } from "./lib/tupleKey.js";
import { filterCounterKey } from "./streams/filterKeyRange.js";
import { cellCounterKey } from "./streams/cellRange.js";
import * as approximateCounter from "./lib/approximateCounter.js";
import { S2Bindings } from "./lib/s2Bindings.js";

function groupFilterValues(values: Primitive | Primitive[]) {
  if (!Array.isArray(values)) {
    return [{ value: values, occurrences: 1 }];
  }
  const groups = new Map<string, { value: Primitive; occurrences: number }>();
  for (const value of values) {
    // Use the Convex wire encoding so bigint, signed zero, and other
    // special floats retain their database equality semantics.
    const key = JSON.stringify(convexToJson(value));
    const group = groups.get(key);
    if (group) {
      group.occurrences += 1;
    } else {
      groups.set(key, { value, occurrences: 1 });
    }
  }
  return groups.values();
}

const geoDocument = v.object({
  key: v.string(),
  coordinates: point,
  sortKey: v.number(),
  filterKeys: v.record(v.string(), v.union(primitive, v.array(primitive))),
});

export const insert = mutation({
  args: {
    document: geoDocument,
    minLevel: v.number(),
    maxLevel: v.number(),
    levelMod: v.number(),
    maxCells: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const s2 = await S2Bindings.load();
    await removePointByKey(ctx, s2, args.document.key, args);
    const pointId = await ctx.db.insert("points", args.document);
    const cells = s2Cells(s2, args.document.coordinates, args);
    const tupleKey = encodeTupleKey(args.document.sortKey, pointId);
    for (const cell of cells) {
      await ctx.db.insert("pointsByCell", { cell, tupleKey });
      await approximateCounter.increment(ctx, pointId, cellCounterKey(cell));
    }
    for (const [filterKey, filterDoc] of Object.entries(
      args.document.filterKeys,
    )) {
      for (const { value: filterValue } of groupFilterValues(filterDoc)) {
        await ctx.db.insert("pointsByFilterKey", {
          filterKey,
          filterValue,
          tupleKey,
        });
        await approximateCounter.increment(
          ctx,
          pointId,
          filterCounterKey(filterKey, filterValue),
        );
      }
    }
  },
});

export const get = query({
  args: {
    key: v.string(),
  },
  returns: v.union(geoDocument, v.null()),
  handler: async (ctx, args) => {
    const result = await ctx.db
      .query("points")
      .withIndex("key", (q) => q.eq("key", args.key))
      .first();
    if (!result) {
      return null;
    }
    const { _id, _creationTime, ...document } = result;
    return document;
  },
});

export const remove = mutation({
  args: {
    key: v.string(),
    minLevel: v.number(),
    maxLevel: v.number(),
    levelMod: v.number(),
    maxCells: v.number(),
  },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const s2 = await S2Bindings.load();
    return await removePointByKey(ctx, s2, args.key, args);
  },
});

function s2Cells(
  s2: S2Bindings,
  point: Point,
  opts: {
    minLevel: number;
    maxLevel: number;
    levelMod: number;
    maxCells: number;
  },
): string[] {
  const leafCellID = s2.cellIDFromPoint(point);
  const cells = [];
  for (let i = opts.minLevel; i <= opts.maxLevel; i += opts.levelMod) {
    const parentCellID = s2.cellIDParent(leafCellID, i);
    cells.push(s2.cellIDToken(parentCellID));
  }
  return cells;
}

async function removePointByKey(
  ctx: MutationCtx,
  s2: S2Bindings,
  key: string,
  opts: {
    minLevel: number;
    maxLevel: number;
    levelMod: number;
    maxCells: number;
  },
): Promise<boolean> {
  const existing = await ctx.db
    .query("points")
    .withIndex("key", (q) => q.eq("key", key))
    .first();
  if (!existing) {
    return false;
  }
  const cells = s2Cells(s2, existing.coordinates, opts);
  const tupleKey = encodeTupleKey(existing.sortKey, existing._id);
  for (const cell of cells) {
    const existingCell = await ctx.db
      .query("pointsByCell")
      .withIndex("cell", (q) => q.eq("cell", cell).eq("tupleKey", tupleKey))
      .unique();
    if (!existingCell) {
      throw new Error(
        `Invariant failed: Missing cell ${cell} for point ${existing._id}`,
      );
    }
    await ctx.db.delete("pointsByCell", existingCell._id);
    await approximateCounter.decrement(ctx, existing._id, cellCounterKey(cell));
  }
  for (const [filterKey, filterDoc] of Object.entries(existing.filterKeys)) {
    for (const { value: filterValue, occurrences } of groupFilterValues(
      filterDoc,
    )) {
      // Older writers indexed every occurrence. The stored array bounds how
      // many rows can belong to this value under either layout.
      const postings = await ctx.db
        .query("pointsByFilterKey")
        .withIndex("filterKey", (q) =>
          q
            .eq("filterKey", filterKey)
            .eq("filterValue", filterValue)
            .eq("tupleKey", tupleKey),
        )
        .take(occurrences);
      if (postings.length === 0) {
        throw new Error(
          `Invariant failed: Missing filterKey ${filterKey}:${filterValue} for point ${existing._id}`,
        );
      }
      for (const posting of postings) {
        await ctx.db.delete("pointsByFilterKey", posting._id);
      }
      await approximateCounter.decrement(
        ctx,
        existing._id,
        filterCounterKey(filterKey, filterValue),
        postings.length,
      );
    }
  }
  await ctx.db.delete("points", existing._id);
  return true;
}
