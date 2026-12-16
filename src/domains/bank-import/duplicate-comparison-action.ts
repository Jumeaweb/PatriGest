"use server";

import { isBankImportPreviewEnabled, isBankImportWriteEnabled } from "./bank-import-availability";
import { z } from "zod";
import { getAuthenticatedUser } from "@/domains/protected-persons/services/authenticated-user";
import type { ComparisonAction, HistoricalOperation } from "./duplicate-comparison";

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const scopeSchema = z.union([z.strictObject({ start: z.iso.date(), end: z.iso.date(), sha256: digest.optional() }),
  z.strictObject({ fileOnly: z.literal(true), sha256: digest })]);
const unavailable = { ok: false, message: "La comparaison avec le journal est indisponible. Réessayez avant de poursuivre." } as const;
const denied = { ok: false, message: "Compte introuvable dans ce dossier ou accès refusé." } as const;
const MAX_SPAN_MS = 370 * 86_400_000;
const PAGE_SIZE = 200;
const MAX_HISTORY = 3000;
const occurrenceSource = z.tuple([z.string().nullable(), z.string().nullable(), z.number().int(),
  z.enum(["debit", "credit"]), z.string(), z.string().nullable()]);

export async function bankDuplicateComparisonAction(
  dossierId: string, accountId: string, request: Parameters<ComparisonAction>[0],
): ReturnType<ComparisonAction> {
  if (!isBankImportPreviewEnabled()) return denied;
  if (!z.uuid().safeParse(dossierId).success || !z.uuid().safeParse(accountId).success) return denied;
  const parsed = scopeSchema.safeParse(request);
  if (!parsed.success) return { ok: false, message: "La période du relevé est manquante ou invalide." };
  const scope = parsed.data;
  if ("start" in scope && (scope.end < scope.start || Date.parse(scope.end) - Date.parse(scope.start) > MAX_SPAN_MS))
    return { ok: false, message: "La période de comparaison doit couvrir au plus 371 jours." };

  try {
    const { supabase } = await getAuthenticatedUser();
    const manage = await supabase.rpc("can_manage_protected_person", { person_id: dossierId });
    if (manage.error || !manage.data) return denied;
    const [person, account] = await Promise.all([
      supabase.from("protected_persons").select("status,archived_at").eq("id", dossierId).maybeSingle(),
      supabase.from("financial_accounts").select("status,account_type,initial_balance_date,opening_date,closing_date")
        .eq("protected_person_id", dossierId).eq("id", accountId).maybeSingle(),
    ]);
    if (person.error || account.error) return unavailable;
    if (!person.data || !account.data || !["checking", "livret_a"].includes(account.data.account_type)) return denied;
    const findDocument = (sha256: string) => supabase.from("bank_statement_document_versions").select("id,bank_statements!inner(financial_account_id)")
      .eq("bank_statements.financial_account_id", accountId).eq("sha256", sha256).eq("integrity_status", "verified").limit(1);
    if ("fileOnly" in scope) {
      const document = await findDocument(scope.sha256);
      return document.error ? unavailable : { ok: true, knownFile: document.data.length > 0 };
    }
    const { start, end, sha256 } = scope;
    const financialAccount = account.data;

    const [exercises, reports, lastReconciliation, statements, document] = await Promise.all([
      supabase.from("management_periods").select("start_date,end_date").eq("protected_person_id", dossierId)
        .eq("status", "closed").lte("start_date", end).gte("end_date", start).limit(101),
      supabase.from("management_reports").select("period_start,period_end").eq("protected_person_id", dossierId)
        .not("finalized_at", "is", null).lte("period_start", end).gte("period_end", start).limit(101),
      supabase.from("bank_statements").select("statement_end_date,bank_reconciliations!inner(status)")
        .eq("financial_account_id", accountId).eq("bank_reconciliations.status", "validated")
        .order("statement_end_date", { ascending: false }).limit(1),
      supabase.from("bank_statements").select("statement_start_date,statement_end_date").eq("financial_account_id", accountId)
        .lte("statement_end_date", end).gte("statement_end_date", start).is("statement_start_date", null)
        .order("statement_end_date").limit(101),
      sha256 ? findDocument(sha256) : null,
    ]);
    const overlap = await supabase.from("bank_statements").select("statement_start_date,statement_end_date")
      .eq("financial_account_id", accountId).lte("statement_start_date", end).gte("statement_end_date", start)
      .order("statement_end_date").limit(101);
    if (exercises.error || reports.error || lastReconciliation.error || statements.error || overlap.error || document?.error)
      return unavailable;
    if ([exercises.data, reports.data, statements.data, overlap.data].some((rows) => rows.length > 100)) return unavailable;

    const operations: HistoricalOperation[] = [];
    for (let offset = 0; ; offset += PAGE_SIZE) {
      const { data, error } = await supabase.from("transactions").select("id,transaction_date,transaction_type,amount,label,cancelled_at,accounting_nature")
        .eq("financial_account_id", accountId).gte("transaction_date", start).lte("transaction_date", end)
        .order("transaction_date").order("id").range(offset, offset + PAGE_SIZE - 1);
      if (error || operations.length + data.length > MAX_HISTORY) return unavailable;
      for (const row of data) {
        const cents = Math.round(Number(row.amount) * 100);
        if (!Number.isSafeInteger(cents) || cents <= 0) return unavailable;
        operations.push({
          id: row.id, date: row.transaction_date, label: row.label, cents,
          direction: row.transaction_type === "expense" || row.transaction_type === "transfer_out" ? "debit" : "credit",
          cancelled: Boolean(row.cancelled_at), transfer: row.transaction_type === "transfer_in" || row.transaction_type === "transfer_out",
          capital: row.accounting_nature === "capital_movement",
        });
      }
      if (data.length < PAGE_SIZE) break;
    }
    const importedOccurrences = [];
    if (sha256 && isBankImportWriteEnabled()) {
      const known = await supabase.from("bank_import_manifests").select("id")
        .eq("protected_person_id", dossierId).eq("financial_account_id", accountId).eq("pdf_sha256", sha256).maybeSingle();
      if (known.error) return unavailable;
      if (known.data) {
        const links = await supabase.from("bank_import_occurrences").select("source_key,source_fields,transaction_id")
          .eq("manifest_id", known.data.id).limit(501);
        if (links.error || links.data.length > 500) return unavailable;
        const ids = links.data.map((link) => link.transaction_id);
        const transactions = ids.length ? await supabase.from("transactions").select("id,cancelled_at").in("id", ids) : null;
        if (transactions?.error) return unavailable;
        const statuses = new Map((transactions?.data ?? []).map((item) => [item.id, Boolean(item.cancelled_at)]));
        for (const link of links.data) {
          const source = occurrenceSource.safeParse(link.source_fields);
          if (!source.success || !statuses.has(link.transaction_id)) return unavailable;
          importedOccurrences.push({ key: link.source_key, source: source.data, transactionId: link.transaction_id,
            cancelled: statuses.get(link.transaction_id)! });
        }
      }
    }
    return { ok: true, context: {
      operations, importedOccurrences,
      protection: {
        accountInactive: person.data.status !== "active" || Boolean(person.data.archived_at) || financialAccount.status !== "active",
        earliest: [financialAccount.initial_balance_date, financialAccount.opening_date ?? ""].sort().at(-1)!,
        closingDate: financialAccount.closing_date,
        reconciledThrough: lastReconciliation.data[0]?.statement_end_date ?? null,
        closed: exercises.data.map((row) => ({ start: row.start_date, end: row.end_date })),
        definitive: reports.data.map((row) => ({ start: row.period_start, end: row.period_end })),
      },
      overlappingStatements: [...overlap.data, ...statements.data]
        .map((row) => ({ start: row.statement_start_date, end: row.statement_end_date })),
      knownFile: Boolean(document?.data?.length),
    } };
  } catch {
    return unavailable;
  }
}
