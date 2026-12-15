export type StoredBankLabelPreference = { id: string; creditorIcs: string; creditorName?: string | null; label: string; revision: number };

export type PreferenceRequest =
  | { kind: "list" }
  | { kind: "create"; creditorIcs: string; creditorName?: string; label: string }
  | { kind: "update"; id: string; revision: number; creditorName?: string; label: string }
  | { kind: "delete"; id: string; revision: number };

export type PreferenceResult =
  | { ok: true; preferences?: StoredBankLabelPreference[]; saved?: StoredBankLabelPreference }
  | { ok: false; message: string };

export type BankPreferenceAction = (request: PreferenceRequest) => Promise<PreferenceResult>;

export function normalizeCreditorName(input: string | null | undefined) {
  if (!input || /[\p{Cc}]/u.test(input)) return undefined;
  const name = input.normalize("NFC").replace(/\s+/gu, " ").trim();
  return [...name].length <= 90 && /\p{L}/u.test(name) ? name : undefined;
}

export function canonicalCreditorIcs(input: string): string | null {
  if (input.length > 80) return null;
  const value = input.replace(/[ \t\r\n\f\v]/gu, "").toUpperCase();
  if (!/^[A-Z]{2}[0-9]{2}[A-Z0-9]{4,31}$/u.test(value)) return null;
  let remainder = 0;
  for (const char of value.slice(7) + value.slice(0, 4)) {
    const code = char.charCodeAt(0);
    remainder = code >= 65 ? (remainder * 100 + code - 55) % 97 : (remainder * 10 + code - 48) % 97;
  }
  return remainder === 1 ? value.slice(0, 4) + "ZZZ" + value.slice(7) : null;
}

export function creditorFromLabelKey(key: string | null) {
  const match = key?.match(/^\["sepa","debit","ics:([A-Z0-9]+)"\]$/u);
  return match ? canonicalCreditorIcs(match[1]) : null;
}

export function creditorLabelKey(creditorIcs: string) {
  return JSON.stringify(["sepa", "debit", "ics:" + creditorIcs]);
}
