import { CheckCircleIcon, ExclamationTriangleIcon, NoSymbolIcon } from "@heroicons/react/20/solid";
import assertNever from "assert-never";
import { DateTime } from "~/components/primitives/DateTime";
import { SimpleTooltip } from "~/components/primitives/Tooltip";
import { cn } from "~/utils/cn";

/** QUARANTINED: found in public, so it can only trigger tasks until its quarantine ends. */
export type ApiKeyStatus = "ACTIVE" | "QUARANTINED" | "EXPIRED" | "REVOKED";

export function apiKeyStatus({
  revokedAt,
  expiresAt,
  quarantineExpiresAt,
  now,
}: {
  revokedAt?: Date | string | null;
  expiresAt?: Date | string | null;
  quarantineExpiresAt?: Date | string | null;
  now: number;
}): ApiKeyStatus {
  if (revokedAt) return "REVOKED";
  if (expiresAt && new Date(expiresAt).getTime() <= now) return "EXPIRED";
  if (quarantineExpiresAt) {
    return new Date(quarantineExpiresAt).getTime() <= now ? "EXPIRED" : "QUARANTINED";
  }
  return "ACTIVE";
}

export function ApiKeyStatusCombo({
  status,
  className,
  iconClassName,
}: {
  status: ApiKeyStatus;
  className?: string;
  iconClassName?: string;
}) {
  return (
    <span className={cn("flex items-center gap-1", className)}>
      <ApiKeyStatusIcon status={status} className={cn("size-4", iconClassName)} />
      <ApiKeyStatusLabel status={status} />
    </span>
  );
}

function ApiKeyStatusLabel({ status }: { status: ApiKeyStatus }) {
  return (
    // system-mono-label: System themes uncolor the label (see tailwind.css)
    <span className={cn("system-mono-label", apiKeyStatusClassNameColor(status))}>
      {apiKeyStatusTitle(status)}
    </span>
  );
}

function ApiKeyStatusIcon({ status, className }: { status: ApiKeyStatus; className: string }) {
  switch (status) {
    case "ACTIVE":
      return <CheckCircleIcon className={cn(apiKeyStatusClassNameColor(status), className)} />;
    case "QUARANTINED":
    case "EXPIRED":
      return (
        <ExclamationTriangleIcon className={cn(apiKeyStatusClassNameColor(status), className)} />
      );
    case "REVOKED":
      return <NoSymbolIcon className={cn(apiKeyStatusClassNameColor(status), className)} />;
    default: {
      assertNever(status);
    }
  }
}

function apiKeyStatusClassNameColor(status: ApiKeyStatus): string {
  switch (status) {
    case "ACTIVE":
      return "text-success";
    case "QUARANTINED":
      return "text-warning";
    case "EXPIRED":
    case "REVOKED":
      return "text-text-dimmed";
    default: {
      assertNever(status);
    }
  }
}

function apiKeyStatusTitle(status: ApiKeyStatus): string {
  switch (status) {
    case "ACTIVE":
      return "Active";
    case "QUARANTINED":
      return "Trigger only";
    case "EXPIRED":
      return "Expired";
    case "REVOKED":
      return "Revoked";
    default: {
      assertNever(status);
    }
  }
}

/** The status of a key found in public: it still triggers tasks, until `until`. */
export function QuarantinedStatus({ until }: { until: Date | string }) {
  return (
    <SimpleTooltip
      asChild
      disableHoverableContent
      button={
        // A span trigger, not a button, inside the row's link.
        <span>
          <ApiKeyStatusCombo status="QUARANTINED" className="text-xs" />
        </span>
      }
      content={
        <>
          Found in public. It can only trigger tasks until{" "}
          <DateTime date={until} showTooltip={false} />, then it stops working.
        </>
      }
    />
  );
}
