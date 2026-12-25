// Size limits for collections in request bodies.
//
// Zod 3 validates every item of an array, and every entry of a record, even
// when the length check has already failed. An oversized body therefore
// produces one issue object per bad item. These helpers reject an oversized
// collection first, so the items are never checked.
//
// By default the issue is fatal, so later refinements (such as the category
// weight sum) never run on the unchecked value. Inside z.union use
// `{ fatal: false }`: Zod 3 then reports this message instead of "Invalid input".

import { z, type ZodTypeAny } from "zod";

interface LimitOptions {
  min?: number;
  fatal?: boolean;
}

function tooBig(ctx: z.RefinementCtx, max: number, message: string, fatal: boolean) {
  ctx.addIssue({ code: z.ZodIssueCode.too_big, type: "array", maximum: max, inclusive: true, message, fatal });
}

/** An array of `min` (default 0) to `max` items. */
export function boundedArray<T extends ZodTypeAny>(
  item: T,
  max: number,
  message: string,
  { min = 0, fatal = true }: LimitOptions = {}
) {
  return z
    .unknown()
    .superRefine((value, ctx) => {
      if (Array.isArray(value) && value.length > max) tooBig(ctx, max, message, fatal);
    })
    .pipe(z.array(item).min(min).max(max, message));
}

/** A record with at most `max` keys. */
export function boundedRecord<K extends z.ZodType<string, any, any>, V extends ZodTypeAny>(
  key: K,
  value: V,
  max: number,
  message: string
) {
  return z
    .unknown()
    .superRefine((input, ctx) => {
      if (input && typeof input === "object" && !Array.isArray(input) && Object.keys(input).length > max) {
        tooBig(ctx, max, message, true);
      }
    })
    .pipe(z.record(key, value));
}
