import { timingSafeEqual } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import type { Database } from "@/types/database";
// @ts-expect-error The Node qualification script imports source files directly.
import { executeLifecycleErasure } from "./lifecycle-erasure-worker.ts";

type Admin = Pick<SupabaseClient<Database>, "rpc" | "storage" | "auth">;
type WorkerOptions = Parameters<typeof executeLifecycleErasure>[2];
const reservation = z.object({ job: z.uuid(), token: z.uuid() });

export function erasureCronAuthorized(secret: string | undefined, authorization: string | null) {
  if (!secret || secret.length < 32 || !authorization) return false;
  const expected = Buffer.from(`Bearer ${secret}`);
  const provided = Buffer.from(authorization);
  return expected.length === provided.length && timingSafeEqual(expected, provided);
}

export function erasureConfirmationKey(value: string | undefined) {
  if (!value || !/^[A-Za-z0-9_-]{43}$/.test(value)) return null;
  const key = Buffer.from(value, "base64url");
  return key.length === 32 && key.toString("base64url") === value ? key : null;
}

export async function dispatchLifecycleErasure(admin: Admin, options: Pick<WorkerOptions, "key" | "inspect" | "send">) {
  const claimed = await admin.rpc("claim_lifecycle_erasure_dispatch");
  if (claimed.error) throw new Error("ERASURE_DISPATCH_CLAIM_FAILED");
  if (claimed.data === null) return { status: "idle" } as const;

  const { job, token } = reservation.parse(claimed.data);
  let deferred: Parameters<NonNullable<WorkerOptions["onDeferred"]>>[0] = "not_ready";
  let outcome: Exclude<Awaited<ReturnType<typeof executeLifecycleErasure>>, "deferred">
    | typeof deferred | "confirmation_unconfirmed" | "worker_error";
  try {
    const status = await executeLifecycleErasure(admin, job, {
      ...options,
      maxStorageBatches: 3,
      trackDelivery: true,
      onDeferred: reason => { deferred = reason; },
    });
    outcome = status === "deferred" ? deferred : status;
  } catch (error) {
    outcome = error instanceof Error && error.message === "ERASURE_CONFIRMATION_UNCONFIRMED"
      ? "confirmation_unconfirmed" : "worker_error";
  }

  const finished = await admin.rpc("finish_lifecycle_erasure_dispatch", {
    p_job: job, p_token: token, p_outcome: outcome,
  });
  if (finished.error || finished.data !== true) throw new Error("ERASURE_DISPATCH_FINISH_FAILED");
  return { status: outcome };
}
