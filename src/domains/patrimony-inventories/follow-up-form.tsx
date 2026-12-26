"use client";

import { type FormEvent, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import { prepareProofFile, ProofFileError } from "@/domains/transactions/services/transaction-proof-file";
import { recordInventoryFollowUp } from "./follow-up-actions";
import { inventoryFollowUpBucket } from "./follow-up-model";

type Props = {
  dossierId: string;
  versionId: string;
  today: string;
  mode: "signature" | "transmission" | "return";
  transmission?: { id: string; date: string };
};

export function InventoryFollowUpForm({ dossierId,versionId,today,mode,transmission }: Props) {
  const router = useRouter();
  const disclosure = useRef<HTMLDetailsElement>(null);
  const running = useRef(false);
  const retry = useRef<{ key: string; id: string } | null>(null);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const [notice,setNotice] = useState("");
  const [returnType,setReturnType] = useState("acknowledgment");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (running.current) return;
    const form = event.currentTarget;
    const values = new FormData(form);
    const selected = values.get("file");
    const type = mode === "return" ? returnType : mode;
    const date = String(values.get("date") ?? "");
    const recipient = values.get("recipient")?.toString().trim() || null;
    const note = values.get("note")?.toString().trim() || null;
    running.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const prepared = await prepareProofFile(selected,mode !== "signature");
      if (mode === "signature" && prepared?.mimeType !== "application/pdf") {
        setError("Le document signé doit être un PDF.");
        return;
      }
      const file = prepared && selected instanceof File ? {
        name:selected.name,type:prepared.mimeType,size:prepared.size,
        hash:Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new Uint8Array(prepared.bytes))),
          (byte) => byte.toString(16).padStart(2,"0")).join(""),
      } : null;
      const payload = {type,date,recipient,note,file,transmissionId:transmission?.id ?? null};
      const key = JSON.stringify(payload);
      if (retry.current?.key !== key) retry.current = {key,id:crypto.randomUUID()};
      const requestId = retry.current.id;
      const result = await recordInventoryFollowUp(dossierId,versionId,{...payload,requestId});
      if ("error" in result) {
        setError(result.error ?? "Impossible d’enregistrer le suivi.");
        return;
      }
      if (!result.published && file && selected instanceof File) {
        // A previous attempt can already have uploaded the bytes at this exact path.
        await createClient().storage.from(inventoryFollowUpBucket).upload(result.path,selected,{contentType:file.type,upsert:false});
        const published = await fetch(`/api/dossiers/${dossierId}/inventaires/${versionId}/suivi/${requestId}`,{
          method:"POST",headers:{"Content-Type":"application/json"},
        });
        if (!published.ok) {
          setError(published.status === 422 ? "Le fichier reçu ne correspond pas au fichier choisi. Vérifiez le document." :
            "Le dépôt n’a pas pu être confirmé. Réessayez avec les mêmes informations.");
          return;
        }
      }
      retry.current = null;
      form.reset();
      setReturnType("acknowledgment");
      if (disclosure.current) {
        if (form.contains(document.activeElement)) {
          disclosure.current.querySelector("summary")?.focus({ preventScroll: true });
        }
        disclosure.current.open = false;
      }
      setNotice(mode === "signature" ? "PDF signé enregistré." : "Suivi enregistré.");
      router.refresh();
    } catch (problem) {
      setError(problem instanceof ProofFileError
        ? problem.message : "Enregistrement impossible. Réessayez avec les mêmes informations.");
    } finally { running.current = false; setBusy(false); }
  }

  return <div className="space-y-2">
    <details ref={disclosure}>
      <summary className="button button-secondary cursor-pointer">
        {mode === "signature" ? "Déposer le PDF signé" : mode === "transmission" ? "Déclarer une transmission" : "Ajouter un accusé ou un retour"}
      </summary>
      <form className="mt-2 space-y-3 rounded-lg bg-slate-50 p-3" onSubmit={submit}>
        <fieldset disabled={busy} className="grid gap-3 sm:grid-cols-2">
          {mode === "return" && <label>Type de retour<select value={returnType} className="auth-input"
            onChange={(event) => setReturnType(event.target.value)}>
            <option value="acknowledgment">Accusé de réception</option><option value="response">Retour du destinataire</option>
          </select></label>}
          <label>{mode === "signature" ? "Date de signature" : mode === "transmission" ? "Date de transmission" : "Date du retour"}
            <input name="date" type="date" className="auth-input" min={transmission?.date} max={today} defaultValue={today} required />
          </label>
          {mode === "transmission" && <label>Destinataire<input name="recipient" className="auth-input" required maxLength={200} /></label>}
          {mode === "return" && <label className="sm:col-span-2">{returnType === "response" ? "Retour du destinataire" : "Observation facultative"}
            <textarea name="note" className="auth-input min-h-20 py-2" maxLength={1500} required={returnType === "response"} />
          </label>}
          <label className="sm:col-span-2">{mode === "signature" ? "PDF signé" : "Justificatif facultatif"}
            <input name="file" type="file" className="auth-input pt-2" required={mode === "signature"}
              accept={mode === "signature" ? "application/pdf" : "application/pdf,image/jpeg,image/png"} />
          </label>
          <button className="button button-primary w-fit">{busy ? "Enregistrement…" : "Enregistrer"}</button>
        </fieldset>
        {error && <p role="alert" className="auth-message auth-message-error">{error}</p>}
      </form>
    </details>
    {notice && <p role="status" className="auth-message auth-message-success">{notice}</p>}
  </div>;
}
