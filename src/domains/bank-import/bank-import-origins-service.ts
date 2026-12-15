import "server-only";
import { z } from "zod";
import { getAuthenticatedUser } from "@/domains/protected-persons/services/authenticated-user";

const nullableId = z.uuid().nullable();
const nullableDate = z.iso.date().nullable();
const count = z.number().int().nonnegative();
const operationOrigins = z.array(z.object({
  manifestId: z.uuid(),
  accountId: z.uuid(),
  imported: z.boolean(),
  periodStart: nullableDate,
  periodEnd: nullableDate,
  valueDate: nullableDate.catch(null),
  originalLabel: z.string().nullable(),
  page: z.string().nullable(),
  statementId: nullableId,
  versionId: nullableId,
  versionNumber: count.nullable(),
  currentVersionNumber: count.nullable(),
}));
const statementOrigins = z.array(z.object({
  manifestId: z.uuid(),
  versionId: z.uuid(),
  versionNumber: count,
  isCurrent: z.boolean(),
  detected: count.nullable(),
  imported: count,
  recognized: count,
  remaining: count.nullable(),
  operations: z.array(z.object({
    id: z.uuid(),
    label: z.string(),
    date: z.iso.date(),
    cancelled: z.boolean(),
    imported: z.boolean(),
  })),
}));

export async function getOperationBankOrigins(personId: string, transactionId: string) {
  const { supabase } = await getAuthenticatedUser();
  const result = await supabase.rpc("get_transaction_bank_import_origins", {
    p_person: personId,
    p_transaction: transactionId,
  });
  const parsed = operationOrigins.safeParse(result.data);
  return !result.error && parsed.success ? parsed.data : null;
}

export async function getStatementBankOrigins(personId: string, accountId: string, statementId: string) {
  const { supabase } = await getAuthenticatedUser();
  const result = await supabase.rpc("get_bank_statement_import_origins", {
    p_person: personId,
    p_account: accountId,
    p_statement: statementId,
  });
  const parsed = statementOrigins.safeParse(result.data);
  return !result.error && parsed.success ? parsed.data : null;
}
