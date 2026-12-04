import { useTypedRouteLoaderData } from "remix-typedjson";
import { type loader } from "~/root";
import { cn } from "~/utils/cn";

const STYLES = {
  test: { className: "bg-yellow-400 text-charcoal-900", label: "TEST admin" },
  prod: { className: "bg-red-600 text-white", label: "PRODUCTION admin" },
} as const;

export function AdminEnvBanner() {
  const adminEnv = useTypedRouteLoaderData<typeof loader>("root")?.adminEnv;
  if (!adminEnv) return null;

  const { className, label } = STYLES[adminEnv];
  return (
    <div
      className={cn(
        "w-full shrink-0 py-0.5 text-center text-xs font-semibold tracking-wide",
        className
      )}
    >
      {label}
    </div>
  );
}
