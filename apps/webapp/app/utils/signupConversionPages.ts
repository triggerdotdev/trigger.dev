// Pages every new account passes through; their URLs carry nothing about the customer.
const SIGNUP_PATHS = new Set(["/confirm-basic-details", "/orgs/new"]);

/** Whether a page is a sign-up page, ignoring case, encoding and a trailing slash. */
export function isSignupConversionPage(pathname: string): boolean {
  let path = pathname;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    // keep the raw path
  }
  return SIGNUP_PATHS.has(path.toLowerCase().replace(/\/+$/, ""));
}

/** Root keeps its data on pathname-only navigations, so re-run it when entering a sign-up page. */
export function enteringSignupConversionPage(currentUrl: URL, nextUrl: URL): boolean {
  return currentUrl.pathname !== nextUrl.pathname && isSignupConversionPage(nextUrl.pathname);
}
