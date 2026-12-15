import { collapse, fold } from "./geometry";

const monthNames = ["janvier", "fevrier", "mars", "avril", "mai", "juin", "juillet", "aout", "septembre", "octobre", "novembre", "decembre"];
const numericDate = String.raw`\d{1,2}\s*[/.-]\s*\d{2}(?:\s*[/.-]\s*(?:\d{4}|\d{2}))?`;
const namedDate = "\\d{1,2}\\s+(?:" + monthNames.join("|") + ")\\s+\\d{4}";
export const datePattern = "(?<![\\d/.-])(?:" + numericDate + "|" + namedDate + ")(?![\\d/.-])";
export const amountPattern = String.raw`(?<![\d.,+-])[+-]?(?:\d{1,3}(?:[ .\u00a0\u202f]\d{3})+|\d+)[,.]\d{2}(?![\d.,])`;

export function findDates(text: string) {
  return [...fold(text).matchAll(new RegExp(datePattern, "gu"))].map((match) => match[0]);
}

function calendarDate(year: number, month: number, day: number) {
  if (year < 1900 || year > 2199) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    ? date.toISOString().slice(0, 10)
    : null;
}

function unique(values: (string | null)[], matches: (value: string) => boolean) {
  const valid = values.filter((value): value is string => value !== null && matches(value));
  return valid.length === 1 ? valid[0] : null;
}

export function dateFrom(raw: string | undefined, period?: { start: string; end: string } | null, operation?: string | null) {
  if (!raw) return null;
  const parts = raw.trim().split(/\s*[/.-]\s*|\s+/u);
  const day = Number(parts[0]);
  const month = monthNames.includes(parts[1]) ? monthNames.indexOf(parts[1]) + 1 : Number(parts[1]);
  if (parts[2]?.length === 4) return calendarDate(Number(parts[2]), month, day);

  const baseYear = Number((operation ?? period?.end)?.slice(0, 4));
  if (!baseYear) return null;
  const years = [baseYear - 1, baseYear, baseYear + 1];
  const candidates = years.filter((year) => !parts[2] || year % 100 === Number(parts[2]))
    .map((year) => calendarDate(year, month, day));
  if (operation) return unique(candidates, (value) => Math.abs(Date.parse(value) - Date.parse(operation)) <= 31 * 86400000);
  if (!period) return null;
  return unique(candidates, (value) => value >= period.start && value <= period.end);
}

export function parseCents(print: string) {
  const [whole, fraction] = print.split(/[,.](?=\d{2}$)/u);
  const value = Number(whole.replace(/[ .\u00a0\u202f]/gu, "")) * 100
    + Number(fraction) * (whole.startsWith("-") ? -1 : 1);
  return Number.isSafeInteger(value) ? value : null;
}

export function detectInstitution(text: string) {
  const value = fold(text);
  if (/\bsg\s+(?:smc|societe marseillaise de credit)\b|\bsociete marseillaise de credit\b|\bsmc\b/.test(value)) return "SG_SMC" as const;
  if (/\bsociete generale\b|\bsg\b/.test(value)) return "SG" as const;
  return null;
}

export function readHeader(text: string, inAccountHeading = false) {
  const normalized = fold(text);
  const iban = normalized.match(/\biban\s*[:.]?\s*(fr[\s\d]{13,31}[a-z0-9\s]{0,20})/u)?.[1]?.replace(/\s/gu, "").slice(0, 27);
  const number = normalized.match(/\b(?:(?:n[°ºo]|identifiant|numero|code|reference|coordonnees)\s*(?:de\s+)?compte|compte(?:\s+(?:courant|bancaire|de\s+particuliers?))?\s+n[°ºo])\s*[:.]?\s*(?:n[°ºo]\s*)?([\d ]{8,26}\d)\b/u)?.[1];
  const national = inAccountHeading ? normalized.match(/^\W*n[°ºo]\s*(\d{5})\s+(\d{5})\s+([a-z0-9]{11})\s+(\d{2})\s*$/u)?.slice(1).join("").toUpperCase() : undefined;
  const statementNumber = normalized.match(/\breleve(?:\s+(?:de compte|bancaire))?\s*n[°ºo]\s*[:.]?\s*(\d{1,8})\b/u)?.[1] ?? null;
  const period = normalized.match(new RegExp("\\bdu\\s+(" + datePattern + ")\\s+au\\s+(" + datePattern + ")", "u"));
  const start = dateFrom(period?.[1]);
  const end = dateFrom(period?.[2]);
  const page = normalized.match(/\bpage\s+(\d{1,3})\s*(?:\/|sur)\s*(\d{1,3})\b/u)
    ?? normalized.match(/\b(\d{1,3})\s*\/\s*(\d{1,3})\s*$/u);
  return {
    accountIdentifier: iban?.length === 27 ? iban.toUpperCase() : national ?? number?.replace(/\s/gu, "") ?? null,
    accountType: /\blivret\s+a\b/u.test(normalized) ? "livret_a" as const
      : /\bcompte\s+(?:courant|bancaire|de\s+particuliers?|de\s+depots?)\b/u.test(normalized) ? "current" as const : null,
    statementNumber,
    period: start && end ? { start, end } : null,
    pageNumber: page ? Number(page[1]) : null,
    expectedPages: page ? Number(page[2]) : null,
  };
}

export function extractReferences(label: string, includeMandates = true) {
  return [...label.matchAll(/\b(?:r[ée]f(?:[ée]rence)?|mandat)\.?\s*[:#]\s*([a-z0-9][a-z0-9./-]{2,})/giu)]
    .filter((match) => includeMandates || !/^mandat/i.test(match[0]))
    .map((match) => match[1]);
}

export function simplifyLabel(label: string) {
  const simplified = collapse(label.replace(/\b(?:r[ée]f(?:[ée]rence)?|mandat)\.?\s*[:#]\s*[a-z0-9][a-z0-9./-]{2,}/giu, ""));
  return simplified && simplified !== collapse(label) ? simplified : null;
}
