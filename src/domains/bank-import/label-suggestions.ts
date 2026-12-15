import { canonicalCreditorIcs } from "./bank-label-preference";
import type { Operation } from "./types";

export type LabelDirection = Operation["direction"];
type Kind = "sepa" | "transfer" | "card" | "cheque" | "cash" | "fee";
type Classification = { officialCategoryId: string; label: string; precision: string | null };
export type LabelHistory = {
  dossierId: string;
  sourceId: string;
  bankLabel: string;
  direction: LabelDirection;
  journalLabel: string;
  classification?: Classification;
};
export type LabelPreference = { dossierId: string; key: string; label: string; creditorName?: string | null };
export type LabelSuggestion = {
  label: string;
  origin: "preference" | "history" | "simplified" | "original";
  counterparty: string | null;
  key: string | null;
  ambiguous: boolean;
  classification?: Classification;
};

const compact = (value: string) => value.replace(/\s+/gu, " ").trim();
const fold = (value: string) => value.normalize("NFD").replace(/\p{M}/gu, "").toUpperCase();
const identity = (value: string) => compact(fold(value).replace(/[^\p{L}\d]+/gu, " "));

const families: [Kind, RegExp, string][] = [
  ["sepa", /^(?:PRELEVEMENT|PRLV|PRLVT)\b/u, "Prélèvement"],
  ["transfer", /^(?:VIREMENT|VIR)\b/u, "Virement"],
  ["card", /^(?:(?:PAIEMENT\s+)?CARTE|CB)\b/u, "Paiement par carte"],
  ["cheque", /^(?:CHEQUE|CHQ|REMISE (?:DE )?CHEQUES?)\b/u, "Chèque"],
  ["cash", /^(?:RETRAIT|DAB)\b/u, "Retrait"],
  ["fee", /^(?:FRAIS|COMMISSION|COTISATION)\b/u, "Frais bancaires"],
];

const sectionPattern = /\b(DE|POUR|VERS|B[ÉE]N[ÉE]FICIAIRE|CR[ÉE]ANCIER|DONNEUR\s+D['’]ORDRE|[ÉE]METTEUR|MOTIF|LIBELL[ÉE]|OBJET|I\.?C\.?S\.?|IDENTIFIANT\s+CR[ÉE]ANCIER(?:\s+SEPA)?|R[ÉE]F(?:[ÉE]RENCE)?(?:\s+(?:OP[ÉE]RATION|MANDAT))?|MANDAT|RUM|IBAN|BIC)\.?\s*[:=]\s*/giu;
const partyFields = ["DE", "POUR", "VERS", "BENEFICIAIRE", "CREANCIER", "DONNEUR D'ORDRE", "EMETTEUR"];
const technicalTail = /\s+(?:I\.?C\.?S\.?|MANDAT|RUM|R[ÉE]F(?:[ÉE]RENCE)?|IBAN|BIC)\b.*$/iu;

function descriptiveName(value: string) {
  const clean = compact(value.replace(technicalTail, "").replace(/^[\s|:–-]+|[\s|:–-]+$/gu, ""));
  return clean.length <= 90 && /\p{L}{2,}/u.test(clean)
    && !/^(?:INCONNU|NON RENSEIGNE|N A|SEPA|CREDITEUR|DEBITEUR|PRELEVEMENT|VIREMENT)$/u.test(identity(clean))
    ? clean : null;
}

function distinct(values: string[]) {
  return [...new Map(values.map((value) => [identity(value), value])).values()];
}

export function describeBankLabel(bankLabel: string, direction: LabelDirection) {
  const label = compact(bankLabel).normalize("NFC");
  const kind = families.find(([, pattern]) => pattern.test(fold(label)));
  if (!kind) return { counterparty: null, key: null, simplified: null, ambiguous: false };
  const [family, , fallback] = kind;
  const markers = [...label.matchAll(sectionPattern)];
  const fields = markers.map((match, i) => ({
    name: fold(match[1]).replace(/[.’]/gu, (character) => character === "’" ? "'" : ""),
    text: label.slice(match.index + match[0].length, markers[i + 1]?.index ?? label.length),
  }));
  const role = (name: string) => partyFields.includes(name) && (
    family === "sepa" && direction === "debit" ? ["DE", "CREANCIER"].includes(name)
      : family === "transfer" && direction === "credit" ? ["DE", "DONNEUR D'ORDRE", "EMETTEUR"].includes(name)
      : family === "transfer" ? ["VERS", "POUR", "BENEFICIAIRE"].includes(name) : false
  );
  const countries = fields.filter(({ name }) => name === "ICS" || name.startsWith("IDENTIFIANT CREANCIER"))
    .map(({ text }) => fold(text).replace(/\s/gu, "")).filter((value) => /^[A-Z]{2}\d{2}[A-Z0-9]{3,31}$/u.test(value));
  const names = distinct(fields.flatMap(({ name, text }) => {
    const cleaned = role(name) ? descriptiveName(text) : null;
    return cleaned ? [cleaned] : [];
  }));
  if (family === "card") {
    const merchant = label.match(/^(?:(?:PAIEMENT\s+)?CARTE|CB)\s+(?:[*X•]+\s*)?\d{4}\s+\d{2}[/.]\d{2}(?:[/.]\d{2,4})?\s+(.+?)(?:\s+(?:REF|MANDAT|MOTIF)\s*[:=].*)?$/iu);
    const value = merchant && descriptiveName(merchant[1]);
    if (value) names.push(value);
  }
  const ids = [...new Set(countries)];
  const ambiguous = names.length > 1 || ids.length > 1;
  const counterparty = !ambiguous ? names[0] ?? null : null;
  const key = !ambiguous && (counterparty || family === "sepa" && ids.length === 1)
    ? JSON.stringify([family, direction, family === "sepa" && ids.length === 1 ? "ics:" + (canonicalCreditorIcs(ids[0]) ?? ids[0]) : "party:" + identity(counterparty!)])
    : null;
  const motives = distinct(fields.flatMap(({ name, text }) => {
    const cleaned = ["MOTIF", "LIBELLE", "OBJET"].includes(name) ? descriptiveName(text) : null;
    return cleaned && !/\b(?:COMPTE|CLIENT|FACTURE|REFERENCE|MANDAT|IBAN)\b/u.test(fold(cleaned)) && !/\d{3,}/u.test(cleaned) ? [cleaned] : [];
  }));
  return { counterparty, key, simplified: ambiguous ? null : counterparty ?? (motives.length === 1 ? motives[0] : fallback), ambiguous };
}

export function suggestLabel(bankLabel: string, direction: LabelDirection, dossierId: string,
  preferences: readonly LabelPreference[], history: readonly LabelHistory[]): LabelSuggestion {
  const details = describeBankLabel(bankLabel, direction);
  const related = details.key && dossierId
    ? [...new Map(history.filter((entry) => entry.dossierId === dossierId && entry.journalLabel.trim()
      && describeBankLabel(entry.bankLabel, entry.direction).key === details.key).map((entry) => [entry.sourceId, entry])).values()]
    : [];
  const labels = distinct(related.map(({ journalLabel }) => compact(journalLabel)));
  const ambiguous = details.ambiguous || labels.length > 1;
  const classifications = related.map(({ classification }) => classification);
  const first = classifications[0];
  const classification = related.length >= 2 && !ambiguous && first && classifications.every((value) =>
    value?.officialCategoryId === first.officialCategoryId && value.precision === first.precision) ? first : undefined;
  const preference = details.key && dossierId
    ? preferences.find((entry) => entry.dossierId === dossierId && entry.key === details.key && entry.label.trim()) : undefined;
  if (preference) return { ...details, ambiguous, classification, label: preference.label, origin: "preference" };
  if (related.length >= 2 && labels.length === 1 && !ambiguous) {
    return { ...details, ambiguous, classification, label: labels[0], origin: "history" };
  }
  return { ...details, ambiguous, label: details.simplified ?? bankLabel, origin: details.simplified ? "simplified" : "original" };
}

export function rememberLabel(preferences: readonly LabelPreference[], dossierId: string, key: string, value: string) {
  const label = compact(value);
  if (!dossierId || !key || !label) return preferences;
  return [...preferences.filter((entry) => entry.dossierId !== dossierId || entry.key !== key), { dossierId, key, label }];
}
