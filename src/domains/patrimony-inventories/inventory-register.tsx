"use client";

import { type FormEvent, useState } from "react";
import { changeInventoryItem } from "./actions";
import { InventoryEuroInput } from "./inventory-euro-input";
import { type InventoryEstimate, type InventoryItem, formatInventoryAmount, formatInventoryDate, inventoryCategories, parseInventoryAmount } from "./model";

function RegisterForm({ dossierId, today, action, item }: {
  dossierId: string; today: string;
  action: "add" | "estimate" | "dispose";
  item?: InventoryItem;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const latestDate = action === "estimate" && item?.disposed_on ? item.disposed_on : today;
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const date = values.get("date") || null;
    const amount = parseInventoryAmount(values.get("amount"));
    if (action === "estimate" && (amount == null || amount < 0)) { setError("Saisissez un montant valide."); return; }
    setBusy(true);
    setError("");
    try {
      const result = await changeInventoryItem(dossierId, action === "add"
        ? { action, designation: values.get("designation"), category: values.get("category"), date }
        : action === "estimate"
          ? { action, item: item?.id, date, amount }
          : { action, item: item?.id, date });
      if ("error" in result) setError(result.error);
      else {
        form.reset();
        const details = form.closest("details");
        if (details) details.open = false;
      }
    } catch {
      setError("Enregistrement interrompu. Réessayez.");
    } finally {
      setBusy(false);
    }
  }

  if (action === "estimate" && item?.acquired_on && latestDate < item.acquired_on) {
    return <p className="mt-2 text-sm text-slate-600">Aucune date d’estimation entre l’acquisition et la cession.</p>;
  }

  return <form onSubmit={submit} className="mt-2 flex flex-wrap items-end gap-3 text-sm">
    {action === "add" && <>
      <label>Catégorie<select name="category" className="auth-input" defaultValue="other">
        {Object.entries(inventoryCategories).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select></label>
      <label>Désignation<input name="designation" className="auth-input" required maxLength={200} /></label>
    </>}
    {action === "estimate" && <label>Montant en euros<InventoryEuroInput required /></label>}
    <label>{action === "add" ? "Acquisition, si connue" : action === "estimate" ? "Date d’estimation" : "Date de cession"}
      <input name="date" type="date" min={item?.acquired_on ?? undefined}
        max={latestDate}
        defaultValue={action === "add" ? undefined : latestDate} className="auth-input" required={action !== "add"} />
    </label>
    <button className="button button-primary" disabled={busy}>{busy ? "Enregistrement…" : "Enregistrer"}</button>
    {error && <p role="alert" className="auth-message auth-message-error w-full">{error}</p>}
  </form>;
}

export function InventoryRegister({ dossierId, today, items, estimates, editable }: {
  dossierId: string; today: string; items: InventoryItem[]; estimates: InventoryEstimate[]; editable: boolean;
}) {
  return <div className="space-y-3">
    {editable && <details className="rounded-xl border border-slate-200 bg-white p-4">
      <summary className="focus-ring w-fit cursor-pointer font-semibold">Ajouter un bien permanent</summary>
      <RegisterForm dossierId={dossierId} today={today} action="add" />
    </details>}
    {!items.length && <p>Aucun bien complémentaire permanent.</p>}
    {items.map((item) => {
      const history = estimates.filter((estimate) => estimate.item_id === item.id);
      const latest = history.find((estimate) => !item.disposed_on || estimate.estimated_on <= item.disposed_on);
      return <section key={item.id} className="rounded-xl border border-slate-200 bg-white p-4">
        <h2 className="break-words font-bold">{item.designation}</h2>
        <p className="text-sm">{inventoryCategories[item.category as keyof typeof inventoryCategories]}
          {item.acquired_on && <> · Acquis le {formatInventoryDate(item.acquired_on)}</>}
        </p>
        {item.disposed_on && <p className="mt-2 flex flex-wrap items-center gap-2 text-sm">
          <span className="rounded-full bg-slate-100 px-2.5 py-0.5 font-semibold text-slate-700">Cédé</span>
          <span>le {formatInventoryDate(item.disposed_on)}</span>
        </p>}
        <p className="mt-2">
          {item.disposed_on && <span className="font-semibold">Dernière estimation connue à la cession · </span>}
          {latest ? <>{formatInventoryAmount(Math.round(latest.amount * 100))} au {formatInventoryDate(latest.estimated_on)}</> : "Valeur inconnue"}
        </p>
        {(history.length > 1 || (history.length > 0 && !latest)) && <details className="mt-2 text-sm">
          <summary className="focus-ring w-fit cursor-pointer font-semibold">Historique des estimations</summary>
          <ul className="mt-2 space-y-1">
            {history.map((estimate) => <li key={estimate.id}>{formatInventoryDate(estimate.estimated_on)} · {formatInventoryAmount(Math.round(estimate.amount * 100))}</li>)}
          </ul>
        </details>}
        {editable && <>
          <details className="mt-2 text-sm"><summary className="focus-ring w-fit cursor-pointer font-semibold">Ajouter une estimation</summary>
            <RegisterForm dossierId={dossierId} today={today} item={item} action="estimate" /></details>
          {!item.disposed_on && <details className="mt-2 text-sm"><summary className="focus-ring w-fit cursor-pointer font-semibold">Enregistrer une cession</summary>
            <RegisterForm dossierId={dossierId} today={today} item={item} action="dispose" /></details>}
        </>}
      </section>;
    })}
  </div>;
}
