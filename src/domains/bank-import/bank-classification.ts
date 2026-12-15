import type { Category } from "@/types/database";

export type ClassificationChoice = { categoryId: string; precision: string };
export type ClassificationPreference = ClassificationChoice & { id: string; creditorIcs: string; creditorName?: string | null; revision: number };
export type AttestedClassification = ClassificationChoice & {
  dossierId: string; operationId: string; identityVersion: 1; creditorIcs: string;
  cancelled: boolean; ordinary: boolean;
};
export type ClassificationRequest =
  | { kind: "list" }
  | ({ kind: "create"; creditorIcs: string; creditorName?: string } & ClassificationChoice)
  | ({ kind: "update"; id: string; revision: number; creditorName?: string } & ClassificationChoice)
  | { kind: "delete"; id: string; revision: number };

export type ClassificationAction = (request: ClassificationRequest) => Promise<
  { ok: true; entries?: ClassificationPreference[]; saved?: ClassificationPreference } | { ok: false; message: string }
>;

export function selectableBankCategories(categories: readonly Category[], direction: "debit" | "credit") {
  return categories.filter((entry) => entry.active && entry.is_system && entry.owner_id === null
    && entry.official_code !== null && entry.official_category_id === null
    && entry.usage === (direction === "debit" ? "expense" : "income"));
}

export function classificationIssue(choice: ClassificationChoice, categories: readonly Category[]) {
  if (!choice.categoryId) return "Sélectionnez une rubrique pour mémoriser cette classification.";
  const category = categories.find((entry) => entry.id === choice.categoryId);
  if (!category) return "Choisissez une rubrique active et compatible.";
  const precision = choice.precision.trim();
  if (category.requires_precision && !precision) return "Renseignez la précision obligatoire pour mémoriser cette classification.";
  if ((!category.requires_precision && precision) || [...precision].length > 160 || /[\p{Cc}]/u.test(precision))
    return "La précision est incompatible avec cette rubrique ou dépasse 160 caractères.";
  return null;
}

export function validBankClassification(choice: ClassificationChoice, categories: readonly Category[]) {
  return classificationIssue(choice, categories) === null;
}

export function proposeBankClassification(dossierId: string, creditorIcs: string | null, categories: readonly Category[],
  preferences: readonly ClassificationPreference[], history: readonly AttestedClassification[]) {
  const preference = creditorIcs ? preferences.find((entry) => entry.creditorIcs === creditorIcs) : undefined;
  const invalidPreference = Boolean(preference && !validBankClassification(preference, categories));
  if (preference && !invalidPreference) return { proposal: preference, origin: "Classification mémorisée", alternatives: [], invalidPreference };
  const evidence = new Map<string, ClassificationChoice>();
  for (const entry of history) {
    if (creditorIcs && entry.creditorIcs === creditorIcs && entry.dossierId === dossierId && entry.identityVersion === 1
      && entry.ordinary && !entry.cancelled && validBankClassification(entry, categories)) {
      evidence.set(entry.operationId, { categoryId: entry.categoryId, precision: entry.precision.trim() });
    }
  }
  const alternatives = [...new Map([...evidence.values()].map((choice) => [JSON.stringify(choice), choice])).values()];
  if (evidence.size >= 2 && alternatives.length === 1)
    return { proposal: alternatives[0], origin: "Historique du dossier", alternatives: [], invalidPreference };
  return { proposal: undefined, origin: undefined, alternatives: alternatives.length > 1 ? alternatives : [], invalidPreference };
}
