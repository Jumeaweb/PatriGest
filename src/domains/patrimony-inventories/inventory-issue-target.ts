import type { InventoryIssue } from "./model";

export function inventoryIssueTarget(issue: InventoryIssue) {
  const name = issue.label;
  const row = issue.lineId ? `ligne-${issue.lineId}` : null;
  if (name.startsWith("Confirmez une mesure")) return { id: "mesure-inventaire", field: "[name=measureId], [data-inventory-measure-link]" };
  if (name.startsWith("Budget prévisionnel")) return { id: "formalites-inventaire", field: "[name=budget]" };
  if (name.startsWith("Indiquez l’officier")) return { id: "formalites-inventaire", field: "[name=officer]" };
  if (name.startsWith("Renseignez la présence")) return { id: "formalites-inventaire", field: "[name=protectedAttendance]" };
  if (name === "Estimation ancienne à confirmer") return { id: "confirmation-estimations", field: "button" };
  if (name === "Le brouillon ne comporte aucune ligne.") return { id: "rubrique-other", field: "button" };
  if (name === "Une date de valorisation est incohérente.") return { id: row ?? "rubrique-accounts", field: "[name=valuedOn]:invalid, [name=valuedOn]" };
  if (name === "Nature du droit à préciser") return { id: row, field: "[name=rightNature]", details: true, fallback: "[data-inventory-evidence]" };
  if (name === "Provenance ou motif de la correction à préciser") return { id: row, field: "[name=note]", details: true };
  if (name.startsWith("Justificatif indisponible")) return { id: row, field: "[data-inventory-evidence]", details: true };
  if (name === "Valeur inconnue") return { id: row, field: "[name=amount]" };
  return { id: row, field: "button" };
}
