import type { ShouldRevalidateFunction } from "@remix-run/react";
import { PROPERTIES_VIEW_PARAM } from "~/components/code/jsonProperties";

/** The span selected in the inspector (it loads from its own route), and its Properties view. */
const CLIENT_ONLY_PARAMS = ["span", PROPERTIES_VIEW_PARAM];

function withoutClientOnlyParams(search: string): string {
  const params = new URLSearchParams(search);
  for (const name of CLIENT_ONLY_PARAMS) params.delete(name);
  params.sort();
  return params.toString();
}

/**
 * Skip the run loader when only the selected span or its Properties view changes.
 * Explicit revalidate() (unchanged URL) and every other param change still revalidate.
 */
export const shouldRevalidateRunPage: ShouldRevalidateFunction = ({
  currentUrl,
  nextUrl,
  formMethod,
  defaultShouldRevalidate,
}) => {
  if (formMethod || currentUrl.pathname !== nextUrl.pathname) {
    return defaultShouldRevalidate;
  }

  if (currentUrl.search === nextUrl.search) {
    return defaultShouldRevalidate;
  }

  if (withoutClientOnlyParams(currentUrl.search) === withoutClientOnlyParams(nextUrl.search)) {
    return false;
  }

  return defaultShouldRevalidate;
};
