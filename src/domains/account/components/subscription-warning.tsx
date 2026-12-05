import type { ReactNode } from "react";
import { Clock3 } from "lucide-react";

export function SubscriptionWarning({ title, children, role = "status" }: {
  title: string;
  children?: ReactNode;
  role?: "status" | "alert";
}) {
  return (
    <div role={role} className="mt-3 flex items-start gap-3 rounded-xl border border-orange-500 bg-orange-50 p-3 text-sm leading-6 text-orange-950 sm:p-4">
      <Clock3 aria-hidden="true" className="mt-0.5 shrink-0 text-orange-800" size={20} />
      <div className="min-w-0 flex-1">
        <p className="font-bold">{title}</p>
        {children && <div className="mt-1">{children}</div>}
      </div>
    </div>
  );
}
