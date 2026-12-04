import { TaskRunStatus } from "@trigger.dev/database";
import { CURRENT_API_VERSION } from "~/api/versions";
import { ApiRetrieveRunPresenter } from "~/presenters/v3/ApiRetrieveRunPresenter.server";
import { untrusted } from "./logFields";

export function formatStatus(status: string): string {
  return status.toLowerCase().replace(/_/g, " ");
}

const DATABASE_STATUSES = new Set<string>(Object.values(TaskRunStatus));

export const renderRunStatus = (status: string, source: string, maxChars: number) =>
  DATABASE_STATUSES.has(status)
    ? formatStatus(
        ApiRetrieveRunPresenter.apiStatusFromRunStatus(status as TaskRunStatus, CURRENT_API_VERSION)
      )
    : untrusted(status, source, maxChars);
