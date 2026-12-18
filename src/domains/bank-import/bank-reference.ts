export const normalizeReference = (value: string | null) => value?.replace(/[^a-z0-9]/gi, "").toUpperCase() ?? "";

const canonical = (ref: string) => /^FR\d{2}[A-Z0-9]{23}$/.test(ref) ? ref.slice(4) : ref;

export function isFullBankReference(ref: string) {
  return /^[0-9]{10}[A-Z0-9]{11}[0-9]{2}$/.test(canonical(ref));
}

export function sameBankReference(a: string, b: string) {
  return Boolean(a && b && (a === b || isFullBankReference(a) && isFullBankReference(b) && canonical(a) === canonical(b)));
}
