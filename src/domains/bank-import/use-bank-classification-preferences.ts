"use client";

import { useRef, useState } from "react";
import type { ClassificationAction, ClassificationPreference, ClassificationRequest } from "./bank-classification";

export function useBankClassificationPreferences(action: ClassificationAction | undefined, editable: boolean) {
  const [entries, setEntries] = useState<ClassificationPreference[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const inFlight = useRef(false);
  async function send(request: ClassificationRequest) {
    if (!action || inFlight.current || (!editable && request.kind !== "list")) return false;
    inFlight.current = true;
    setBusy(true); setError(""); setNotice("");
    if (request.kind === "list") setEntries(null);
    try {
      const result = await action(request);
      if (!result.ok) { setError(result.message); return false; }
      if (request.kind === "list") setEntries(result.entries ?? []);
      if (request.kind === "delete") {
        setEntries((current) => current?.filter((item) => item.id !== request.id) ?? null);
        setNotice("Classification mémorisée supprimée.");
      }
      if (result.saved) {
        const saved = result.saved;
        setEntries((current) => [...(current ?? []).filter((item) => item.id !== saved.id), saved]);
        setNotice("Préférence de classification enregistrée.");
      }
      return true;
    } catch {
      setError("Impossible de confirmer la requête. Actualisez les classifications et vérifiez votre saisie.");
      return false;
    } finally { inFlight.current = false; setBusy(false); }
  }
  return { entries, busy, error, notice, editable, send, refresh: () => void send({ kind: "list" }) };
}
