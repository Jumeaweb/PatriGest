import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/types/database";
import { z } from "zod";
// @ts-expect-error The Node maintenance entry point uses source extensions.
import { erasureReviewSchema } from "./lifecycle-erasure-review.ts";

const claimSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("done") }),
  z.object({ state: z.enum(["irreversible", "completed"]), token: z.uuid() }),
]);
type ReviewedCustomer = z.infer<typeof erasureReviewSchema>["customers"][number];
type Admin = Pick<SupabaseClient<Database>, "rpc" | "storage" | "auth">;
const providerDeferrals = {
  unavailable: "stripe_unavailable", provider_scope: "stripe_scope", incomplete_inventory: "stripe_inventory",
  active_contract: "stripe_contract", unsettled_payment: "stripe_payment",
} as const;
type DeferredReason = "not_ready" | "document_operations" | "seal_declined" | typeof providerDeferrals[keyof typeof providerDeferrals];

type Send = (message: { to: string; subject: string; text: string; html: string; idempotencyKey: string }) => Promise<string | null | { rejected: true }>;

function sealAddress(job: string, address: string, key: Buffer) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(job));
  const payload = Buffer.concat([cipher.update(address, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), payload]).toString("base64url");
}

function openAddress(job: string, envelope: string, key: Buffer) {
  const bytes = Buffer.from(envelope, "base64url");
  const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
  decipher.setAAD(Buffer.from(job));
  decipher.setAuthTag(bytes.subarray(12, 28));
  return z.email().parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8"));
}

export async function executeLifecycleErasure(admin: Admin, id: string, options: {
  key: Buffer;
  inspect: (subject: ReviewedCustomer) => Promise<string>;
  send: Send;
  onDeferred?: (reason: DeferredReason) => void;
  maxStorageBatches?: number;
  trackDelivery?: boolean;
}) {
  const job = z.uuid().parse(id);
  if (options.key.length !== 32) throw new Error("ERASURE_KEY_INVALID");
  function defer(reason: DeferredReason) {
    options.onDeferred?.(reason);
    return "deferred" as const;
  }
  const claim = async () => {
    const result = await admin.rpc("claim_sealed_lifecycle_erasure", { p_job: job });
    if (result.error) throw new Error("ERASURE_CLAIM_FAILED");
    return result.data === null ? null : claimSchema.parse(result.data);
  };
  let work = await claim();
  if (!work) {
    const reserved = await admin.rpc("reserve_lifecycle_erasure_review", { p_job: job });
    if (reserved.error) throw new Error("ERASURE_REVIEW_FAILED");
    if (!reserved.data) return defer("not_ready");
    const review = erasureReviewSchema.parse(reserved.data);
    let sealed = false;
    try {
      if (review.operationsPending) return defer("document_operations");
      for (const customer of review.customers) {
        if (customer.mode !== "test") return defer("stripe_scope");
      }
      const findings = await Promise.all(review.customers.map(options.inspect));
      const blocked = findings.find(finding => finding !== "clear");
      if (blocked !== undefined) return defer(Object.hasOwn(providerDeferrals, blocked)
        ? providerDeferrals[blocked as keyof typeof providerDeferrals] : "stripe_unavailable");
      const { data: address, error } = await admin.rpc("lifecycle_erasure_recipient", { p_job: job, p_review_lease: review.lease });
      if (error) throw new Error("ERASURE_RECIPIENT_FAILED");
      const outcome = await admin.rpc("seal_lifecycle_erasure", {
        p_job: job, p_review_lease: review.lease, p_stripe_subjects: review.customers,
        p_expected_email: address, p_confirmation_ciphertext: address ? sealAddress(job, z.email().parse(address), options.key) : null,
      });
      if (outcome.error) throw new Error("ERASURE_SEAL_FAILED");
      sealed = outcome.data === true;
      if (!sealed) return defer("seal_declined");
    } finally {
      if (!sealed) await admin.rpc("finish_lifecycle_erasure_review", { p_job: job, p_lease: review.lease });
    }
    work = await claim();
  }
  if (!work) return defer("not_ready");
  if (work.state === "done") return "already_completed";
  const access = { p_job: job, p_token: work.token };
  let sent = false;
  try {
    if (work.state === "irreversible") {
      for (let batches = 0;; batches++) {
        const batch = await admin.rpc("list_sealed_lifecycle_erasure_objects", access);
        if (batch.error || !batch.data) throw new Error("ERASURE_STORAGE_INVENTORY_FAILED");
        if (!batch.data.length) break;
        if (batches >= (options.maxStorageBatches ?? Infinity)) return "incomplete";
        const bucket = batch.data[0].bucket;
        const attempted = batch.data.filter(object => object.bucket === bucket).map(object => object.path);
        const removed = await admin.storage.from(bucket).remove(attempted);
        if (removed.error || !removed.data?.length) throw new Error("ERASURE_STORAGE_DELETE_FAILED");
      }
      const auth = await admin.rpc("lifecycle_erasure_auth_target", access);
      if (auth.error) throw new Error("ERASURE_AUTH_BARRIER_FAILED");
      if (auth.data) {
        const removed = await admin.auth.admin.deleteUser(auth.data);
        if (removed.error && removed.error.code !== "user_not_found") throw new Error("ERASURE_AUTH_DELETE_FAILED");
      }
    }
    const completed = await admin.rpc("complete_lifecycle_erasure", access);
    if (completed.error) throw new Error("ERASURE_COMPLETION_FAILED");
    if (completed.data) {
      const to = openAddress(job, completed.data, options.key);
      const text = "Votre compte PatriGest et ses dossiers ont été supprimés. Pour toute question, contactez support@jumeaweb.fr.";
      if (options.trackDelivery) {
        const attempt = await admin.rpc("mark_lifecycle_erasure_delivery", { ...access, p_phase: "attempt" });
        if (attempt.error || attempt.data !== true) throw new Error("ERASURE_CONFIRMATION_UNCONFIRMED");
      }
      const delivered = await options.send({ to, subject: "PatriGest — Suppression de votre compte confirmée",
        text, html: `<p>${text}</p>`, idempotencyKey: `patrigest-erasure/${job}` });
      sent = typeof delivered === "string" && delivered.length > 0;
      if (options.trackDelivery && delivered && typeof delivered === "object" && delivered.rejected) {
        await admin.rpc("mark_lifecycle_erasure_delivery", { ...access, p_phase: "rejected" });
      }
      if (!sent) throw new Error("ERASURE_CONFIRMATION_UNCONFIRMED");
    }
    return "completed";
  } finally {
    const release = await admin.rpc("release_sealed_lifecycle_erasure", { ...access, p_confirmation_sent: sent });
    if (release.error || release.data !== true) throw new Error("ERASURE_WORKER_RELEASE_FAILED");
  }
}
