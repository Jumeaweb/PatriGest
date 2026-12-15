import { z } from "zod";

const cents = z.number().int().min(-99999999999999).max(99999999999999);
const date = z.iso.date();
const direction = z.enum(["debit", "credit"]);
export const bankImportPayloadSchema = z.strictObject({
  requestId: z.uuid(), confirmed: z.literal(true), sha256: z.string().regex(/^[a-f0-9]{64}$/),
  accountType: z.enum(["current", "livret_a"]), accountReference: z.string().min(1).max(100),
  reviewMode: z.literal("selection").optional(),
  start: date, end: date, opening: cents.nullable(), closing: cents.nullable(), debit: cents.nullable(), credit: cents.nullable(),
  checkpoints: z.array(z.strictObject({ before: z.number().int().positive(), balance: cents })).max(60),
  rows: z.array(z.strictObject({
    key: z.string().regex(/^[pm]:\d+:\d+:\d+$/).max(40),
    source: z.tuple([date.nullable(), date.nullable(), cents, direction, z.string().max(800), z.string().max(35).nullable()]),
    position: z.number().int().positive(), mode: z.enum(["removed", "omit", "existing", "known", "import"]), verified: z.boolean(),
    cents: cents.nullable(), date: date.nullable(), valueDate: date.nullable(), direction, label: z.string().max(300),
    category: z.uuid().nullable(), precision: z.string().max(160).nullable(), existing: z.uuid().nullable(),
    distinct: z.boolean(), candidates: z.array(z.uuid()).max(3000),
  })).min(1).max(500),
}).refine((payload) => payload.reviewMode === "selection"
  ? payload.rows.every((row) => row.mode !== "import" && row.mode !== "existing" || row.verified)
  : payload.opening !== null && payload.closing !== null && payload.rows.every((row) => row.verified));
