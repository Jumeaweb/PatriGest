export const preferenceSubmitClass = "button button-secondary disabled:cursor-not-allowed disabled:border-slate-300 disabled:bg-slate-100 disabled:text-slate-600 disabled:opacity-70";

function fold(value: string) {
  return value.normalize("NFD").replace(/\p{M}/gu, "").toLocaleLowerCase("fr").trim();
}

export function matchesPreferenceSearch(query: string, ...values: (string | null | undefined)[]) {
  const needle = fold(query);
  return !needle || values.some((value) => value && fold(value).includes(needle));
}
