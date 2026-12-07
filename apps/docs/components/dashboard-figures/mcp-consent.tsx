// The Authorize application page an MCP client opens at sign-in, with a shortened scope list.
// Drawn from source and a reference screenshot; the webapp files it mirrors are its `sources` in
// lib/dashboard-figures.ts.
import { Button } from "./chrome";

// describeScopes labels, in the scope list's order; a representative subset.
const scopes = [
  "Read alerts",
  "Read deployments",
  "Read errors",
  "Read projects",
  "Read runs",
  "Read tasks",
  "Trigger tasks",
  "Manage deployments",
  "Resolve and ignore errors",
  "Cancel and replay runs",
  "Manage tasks",
  "Manage webhooks",
];

const small = "font-sans text-sm font-medium text-text-dimmed";
const extraSmall = "font-sans text-xs font-medium text-text-dimmed";

export function McpConsentFigure() {
  return (
    <div className="h-full bg-background-dimmed p-3.5">
      <div className="flex flex-col gap-4">
        <div className="pb-4 font-sans text-2xl leading-7 font-semibold tracking-tight text-text-bright whitespace-nowrap">
          Authorize application
        </div>
        <div className="font-sans text-base font-medium text-text-dimmed">
          <span className="font-medium text-text-bright">claude.ai</span> wants to access your
          Trigger.dev account.
        </div>
        <div className={small}>Self-reported name: "Claude Code"</div>
        <div className="flex flex-col gap-3 rounded-md border border-grid-bright p-3">
          <div>
            <div className={small}>Signed in as</div>
            <div className="font-sans text-base font-medium text-text-bright">sam@example.com</div>
            <div className={small}>Sam Lee</div>
            <div className={extraSmall}>
              Not you? <span className="text-text-link">Switch account</span>
            </div>
          </div>
          <div>
            <div className={small}>This will allow it to:</div>
            <div className="mt-1 columns-2 text-sm text-text-bright">
              {scopes.map((scope) => (
                <div key={scope} className="break-inside-avoid">
                  <span className="mr-2">•</span>
                  {scope}
                </div>
              ))}
            </div>
            <div className={`${extraSmall} mt-2`}>
              Organization owners and admins can change when tools ask for confirmation, or turn off
              MCP access, in Organization settings → Access.
            </div>
          </div>
        </div>
        <div className={extraSmall}>
          Approving creates an access token that you can review and revoke in your account settings.
        </div>
        <div className="flex flex-col gap-3">
          <Button variant="primary" size="large" fullWidth mark="authorize">
            Authorize
          </Button>
          <Button variant="secondary" size="large" fullWidth>
            Deny
          </Button>
        </div>
      </div>
    </div>
  );
}
