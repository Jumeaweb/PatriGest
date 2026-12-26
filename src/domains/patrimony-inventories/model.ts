
export type InventorySection = "accounts" | "property" | "other" | "debts";
export type InventoryValueState = "known" | "unknown" | "absent" | "not_applicable";

export type InventoryDraft = {
  id: string;
  protected_person_id: string;
  reference_date: string;
  measure_id: string | null;
  draft_open: boolean;
  correction_reason: string | null;
  formalities: Record<string, string>;
  revision: number;
  created_by: string | null;
  updated_at: string;
};

export type InventoryLine = {
  id: string;
  inventory_id: string;
  source_key: string;
  section: InventorySection;
  designation: string;
  category: string | null;
  amount: number | null;
  value_state: InventoryValueState;
  valued_on: string | null;
  provenance: string;
  source_amount: number | null;
  source_valued_on: string | null;
  source_estimate_id: string | null;
  presence_uncertain: boolean;
  presence_confirmed_at: string | null;
  presence_confirmed_by: string | null;
  edited_by: string | null;
  edited_at: string | null;
  note: string | null;
  right_nature: string | null;
  share_percent: number | null;
  confirmed_at: string | null;
  confirmed_by: string | null;
};

export type InventoryItem = {
  id: string;
  protected_person_id: string;
  category: string;
  designation: string;
  acquired_on: string | null;
  disposed_on: string | null;
  created_by: string | null;
};

export type InventoryEstimate = {
  id: string;
  item_id: string;
  estimated_on: string;
  amount: number;
  entered_by: string | null;
  entered_at: string;
};

export const inventorySections: ReadonlyArray<{ id: InventorySection; label: string }> = [
  { id: "accounts", label: "Comptes et placements" },
  { id: "property", label: "Immobilier" },
  { id: "other", label: "Autres biens et droits" },
  { id: "debts", label: "Dettes" },
];

export const inventoryCategories = {
  vehicle: "Véhicule",
  furniture: "Mobilier",
  appliances: "Électroménager",
  jewelry: "Bijoux",
  valuables: "Objet de valeur",
  collection: "Collection",
  art: "Œuvre d’art",
  receivable: "Créance",
  other: "Autre bien ou droit",
} as const;

export const inventoryStates: Record<InventoryValueState, string> = {
  known: "Valeur renseignée",
  unknown: "Valeur inconnue",
  absent: "Absence déclarée",
  not_applicable: "Non applicable",
};

export function getInventoryTotals(lines: readonly InventoryLine[]) {
  let assets = 0;
  let debts = 0;
  let partial = false;

  for (const line of lines) {
    if (line.value_state === "unknown" || (line.presence_uncertain && !line.presence_confirmed_at)) partial = true;
    if (line.amount === null) continue;
    const cents = Math.round(line.amount * 100);
    const basisPoints = Math.round((line.share_percent ?? 100) * 100);
    const share = Math.sign(cents) * Number((BigInt(Math.abs(cents)) * BigInt(basisPoints) + BigInt(5000)) / BigInt(10000));
    if (line.section === "debts") debts += share;
    else assets += share;
  }

  return { assets, debts, net: assets - debts, partial };
}

export function formatInventoryAmount(cents: number) {
  return new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" }).format(cents / 100);
}

export function formatInventoryDate(date: string) {
  return new Intl.DateTimeFormat("fr-FR", { timeZone: "UTC" }).format(new Date(date + "T00:00:00Z"));
}

export const inventoryAmountPattern = "(?:[0-9]{1,12}|[0-9]{1,3}(?:[ \u00a0\u202f][0-9]{3}){1,3})(?:[,.][0-9]{1,2})?";

export function parseInventoryAmount(value: FormDataEntryValue | null) {
  if (typeof value !== "string" || value.trim() === "") return null;
  const text = value.trim();
  if (!new RegExp(`^-?${inventoryAmountPattern}$`).test(text)) return undefined;
  return Number(text.replace(/[ \u00a0\u202f]/g, "").replace(",", "."));
}

export function formatInventoryAmountInput(value: number | null) {
  if (value === null) return "";
  return new Intl.NumberFormat("fr-FR", {
    useGrouping: false, minimumFractionDigits: 2, maximumFractionDigits: 2,
  }).format(value);
}

export function isInventoryValueAdjusted(line: InventoryLine) {
  return !!line.edited_at && !line.source_key.startsWith("manual:") &&
    (line.amount !== line.source_amount || line.valued_on !== line.source_valued_on);
}


export type InventoryIssue = { label: string; blocking: boolean; lineId?: string };
export type InventoryMeasure = { id: string; type: string; start: string | null; end: string | null; reference: string | null };
export type InventoryReview = { issues: InventoryIssue[]; measures: InventoryMeasure[] };
export type InventoryDocument = { kind: "bank" | "proof"; document_id: string; name: string; version_number: number };
export type InventoryEvidence = { id: string; inventory_id: string; line_id: string | null; version_id: string | null; bank_version_id: string | null; proof_version_id: string | null };

export type InventorySnapshot = {
  pdfLayout?: 2;
  referenceDate: string;
  person: string;
  birthDate: string | null;
  measure: InventoryMeasure & { decision: string | null; court: string | null };
  holder: string;
  author: string;
  lines: InventoryLine[];
  issues: InventoryIssue[];
  reserve: string | null;
  correctionReason: string | null;
  formalities: Record<string, string>;
  totals: ReturnType<typeof getInventoryTotals>;
  documents: { id: string; lineId: string; name: string; version: number; sha256: string }[];
};

export type InventoryVersion = {
  id: string;
  inventory_id: string;
  version_number: number;
  draft_revision: number;
  validated_at: string;
  validated_by: string;
  snapshot: import("@/types/database").Json;
};

const measureNames: Record<string, string> = {
  guardianship: "Tutelle",
  reinforced_curatorship: "Curatelle renforcée",
  simple_curatorship: "Curatelle simple",
  safeguard_of_justice: "Sauvegarde de justice",
  safeguard_with_special_mandate: "Sauvegarde de justice avec mandat spécial",
  future_protection_mandate: "Mandat de protection future",
  family_authorization: "Habilitation familiale",
  judicial_support_measure: "Mesure d’accompagnement judiciaire",
};

export function inventoryMeasureLabel(type: string) {
  return measureNames[type] ?? type;
}

export function inventoryUsesArticle503(type: string | undefined) {
  return type === "guardianship" || type === "reinforced_curatorship";
}

export function inventoryEstablishedOn(timestamp: string) {
  return new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris" }).format(new Date(timestamp));
}
