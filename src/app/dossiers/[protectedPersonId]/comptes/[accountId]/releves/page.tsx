import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { z } from "zod";
import { PrivateShell } from "@/components/layout/private-shell";
import { AppBreadcrumb } from "@/components/ui/app-breadcrumb";
import { parseBankStatementPage, type BankStatementQuery } from "@/domains/bank-statements/bank-statement-pagination";
import { isBankStatementDurableOperationsEnabled } from "@/domains/bank-statements/bank-statement-durable-availability";
import { BankStatementManager } from "@/domains/bank-statements/components/bank-statement-manager";
import { BankStatementPagination } from "@/domains/bank-statements/components/bank-statement-pagination";
import { getBankReconciliationListStates } from "@/domains/bank-statements/reconciliation-service";
import { BankStatementAssociatedOperations } from "@/domains/bank-import/bank-import-origins";
import { getBankStatement, getBankStatementPage } from "@/domains/bank-statements/services";
import { FinancialNavigation } from "@/domains/financial-accounts/components/financial-navigation";
import { getFinancialAccountEntryHref } from "@/domains/financial-accounts/financial-account-entry";
import { getFinancialAccount } from "@/domains/financial-accounts/services/financial-account-service";
import { isValuationAccount } from "@/domains/financial-accounts/utils/financial-account-utils";
import { DossierNavigation } from "@/domains/protected-persons/components/dossier-navigation";
import { getProtectedPerson } from "@/domains/protected-persons/services/protected-person-service";

export const metadata: Metadata = { title: "Relevés bancaires" };
export const dynamic = "force-dynamic";

export default async function Page({
  params,
  searchParams,
}: {
  params: Promise<{ protectedPersonId: string; accountId: string }>;
  searchParams: Promise<BankStatementQuery & { releve?: string | string[] }>;
}) {
  const [{ protectedPersonId, accountId }, query] = await Promise.all([params, searchParams]);
  if (![protectedPersonId, accountId].every((id) => z.uuid().safeParse(id).success)) {
    notFound();
  }
  const [person, account] = await Promise.all([
    getProtectedPerson(protectedPersonId),
    getFinancialAccount(accountId),
  ]);
  if (!person || !account || account.protected_person_id !== protectedPersonId) {
    notFound();
  }

  const statementId = z.uuid().safeParse(query.releve);
  if (query.releve !== undefined && !statementId.success) notFound();
  const [statementPage, selectedStatement] = await Promise.all([
    getBankStatementPage(accountId, parseBankStatementPage(query.page)),
    statementId.success ? getBankStatement(accountId, statementId.data) : null,
  ]);
  if (statementId.success && !selectedStatement) notFound();
  const reconciliations = await getBankReconciliationListStates(
    statementPage.items.map((item) => item.id),
  );
  const accountHref = getFinancialAccountEntryHref(
    protectedPersonId,
    accountId,
    isValuationAccount(account.account_type),
  );
  const pathname = `/dossiers/${protectedPersonId}/comptes/${accountId}/releves`;

  return (
    <PrivateShell
      current="dossiers"
      dossier={{
        id: protectedPersonId,
        name: `${person.first_name} ${person.last_name}`,
        current: "accounts",
        accessRole: person.accessRole,
      }}
    >
      <AppBreadcrumb items={[
        { label: "Dossiers", href: "/dossiers" },
        { label: `${person.first_name} ${person.last_name}`, href: `/dossiers/${protectedPersonId}/comptes` },
        { label: "Comptes et patrimoine", href: `/dossiers/${protectedPersonId}/comptes` },
        { label: account.account_name, href: accountHref },
        { label: "Relevés" },
      ]} />
      <p className="text-xs font-bold uppercase tracking-[0.12em] text-[#2563EB]">
        {person.first_name} {person.last_name}
      </p>
      <h1 className="mt-1 text-2xl font-bold">Relevés bancaires</h1>
      <p className="mt-1 text-sm font-semibold">{account.account_name}</p>
      <p className="text-xs text-[#64748B]">
        {account.institution_name}{account.account_reference ? ` · ${account.account_reference}` : ""}
      </p>
      <DossierNavigation protectedPersonId={protectedPersonId} current="accounts" />
      <FinancialNavigation protectedPersonId={protectedPersonId} accountId={accountId} current="statements" />
      {selectedStatement && <BankStatementAssociatedOperations personId={protectedPersonId} accountId={accountId} statementId={selectedStatement.id} statementEnd={selectedStatement.statement_end_date} />}
      <BankStatementPagination
        pathname={pathname}
        values={query}
        page={statementPage.page}
        totalPages={statementPage.totalPages}
      />
      <BankStatementManager
        personId={protectedPersonId}
        accountId={accountId}
        items={statementPage.items}
        totalCount={statementPage.totalCount}
        reconciliations={reconciliations}
        canManage={person.accessRole !== "read_only"}
        durableOperationsEnabled={isBankStatementDurableOperationsEnabled()}
      />
      <BankStatementPagination
        pathname={pathname}
        values={query}
        page={statementPage.page}
        totalPages={statementPage.totalPages}
      />
    </PrivateShell>
  );
}
