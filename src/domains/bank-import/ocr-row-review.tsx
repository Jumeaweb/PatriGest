import { formatAmount, pendingOcr, type ReviewRow } from "./preview-model";
import type { Evidence, OcrField, OcrReading, OcrResolution } from "./types";

const fieldName: Record<OcrField, string> = {
  date: "Date d’opération", valueDate: "Date de valeur", cents: "Montant", direction: "Sens", label: "Libellé",
};
const link = "text-blue-700 underline";
const money = new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" });
function display(reading: OcrReading, field: OcrField) {
  switch (field) {
    case "cents": return money.format(reading.cents / 100);
    case "direction": return reading.direction === "debit" ? "Dépense" : "Recette";
    case "date":
    case "valueDate": return reading[field]?.split("-").reverse().join("/") ?? "Date illisible";
    case "label": return reading.label || "Libellé illisible";
  }
}

export function ocrReviewLabel(row: ReviewRow) {
  const review = row.source?.ocr;
  if (!review) return undefined;
  if (review.kind === "ambiguous") return "Rapprochement OCR ambigu";
  if (review.kind === "single") return "Ligne lue une seule fois";
  return review.fields.map((field) => fieldName[field]).join(", ") + " · écart OCR";
}

export function OcrRowReview({ row, editable, select, update }: {
  row: ReviewRow; editable: boolean; select: (source: Evidence) => void; update: (change: Partial<ReviewRow>) => void;
}) {
  const source = row.source;
  const review = source?.ocr;
  if (!source || !review) return null;
  const pending = pendingOcr(row);
  const resolve = (field: OcrResolution, correction?: Partial<ReviewRow>) =>
    update({ ...correction, resolvedOcr: [...(row.resolvedOcr ?? []), field] });
  const primaryName = review.reading === "preferred" ? "Lecture principale" : "Autre lecture";
  const readings: OcrReading[] = [source, ...review.alternatives];
  const fields: OcrField[] = review.kind === "matched" ? review.fields : ["date", "cents", "direction", "label"];
  return <div className="space-y-2 border-l-2 border-amber-300 pl-2">
    {review.kind !== "matched" && <p>{review.kind === "single"
      ? "Cette ligne n’apparaît que dans une lecture. Vérifiez sa présence sur le PDF."
      : "Plusieurs rapprochements sont possibles. Vérifiez que cette ligne correspond à une opération distincte sur le PDF."}</p>}
    {readings.map((reading, index) => {
      const title = index === 0 ? primaryName : (review.reading === "preferred" ? "Autre lecture" : "Lecture principale")
        + (review.alternatives.length > 1 ? " · correspondance " + index : "");
      return <div key={index} className="space-y-1">
        <p><strong>{title}</strong>{" "}
          <button type="button" className={link} onClick={() => select(reading.origin)}>Voir la zone · page {reading.origin.page}</button>
        </p>
        <ul className="space-y-1">{fields.map((field) => {
          const correction = field === "date" && reading.date ? { date: reading.date }
            : field === "cents" && reading.cents > 0 ? { amount: formatAmount(reading.cents) }
            : field === "direction" ? { direction: reading.direction } : null;
          return <li key={field} className="break-words">
            {fieldName[field]} · {display(reading, field)}{" "}
            {editable && review.kind === "matched" && correction && (field === "date" || field === "cents" || field === "direction")
              && <button type="button" className={link} aria-label={"Retenir " + fieldName[field].toLowerCase() + " · " + title}
                onClick={() => resolve(field, correction)}>Retenir</button>}
          </li>;
        })}</ul>
      </div>;
    })}
    {editable && pending.includes("presence") && <button type="button" className={link} onClick={() => resolve("presence")}>
      {review.kind === "ambiguous" ? "Retenir comme opération distincte" : "Retenir cette opération"}
    </button>}
    {editable && pending.length === 0 && <p className="text-slate-600">Ligne disponible pour validation après les autres contrôles.</p>}
  </div>;
}
