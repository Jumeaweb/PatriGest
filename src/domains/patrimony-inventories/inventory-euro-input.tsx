import type { ComponentProps } from "react";
import { inventoryAmountPattern } from "./model";

type Props = Omit<ComponentProps<"input">, "type" | "inputMode" | "name" | "pattern" | "className"> & {
  signed?: boolean;
};

export function InventoryEuroInput({ signed = false, ...props }: Props) {
  return <span className="relative block">
    <input {...props} type="text" name="amount" inputMode="decimal"
      pattern={(signed ? "-?" : "") + inventoryAmountPattern} className="auth-input pr-8! text-right tabular-nums" />
    <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-sm text-slate-600">€</span>
  </span>;
}
