// The page a confirmation link opens: the question, the client, tool and target, the call's
// preview with its copy button, and Deny / Approve. Drawn from source and a reference screenshot;
// the webapp files it mirrors are its `sources` in lib/dashboard-figures.ts.
import { Button } from "./chrome";
import * as I from "./icons";

const preview =
  'trigger_task {"environment":"dev","payload":{"name":"Sam"},"projectRef":"proj_exampleexample123456","taskId":"hello-world"}';

export function McpConfirmFigure() {
  return (
    <div className="h-full bg-background-dimmed px-8">
      <div className="flex w-full flex-col items-center py-8 [overflow-wrap:anywhere]">
        <div className="pb-4 text-center font-sans text-2xl leading-7 font-semibold tracking-tight text-text-bright">
          Approve "trigger_task"?
        </div>
        <div className="mb-3 text-center font-sans text-base font-medium text-text-dimmed">
          Claude Code (claude.ai) wants to run{" "}
          <strong className="text-text-bright">trigger_task</strong> on "Acme" / "hello-world" /
          development ("dev").
        </div>
        <div
          data-mark="preview"
          className="relative mb-4 w-full rounded-md border border-grid-bright bg-background-bright"
        >
          <div className="absolute right-2 top-2 flex h-8 shrink-0 items-center justify-center rounded border border-border-bright bg-background-hover px-1.5 text-text-dimmed">
            <I.ClipboardIcon className="size-4" />
          </div>
          <div className="whitespace-pre-wrap break-all p-3 pr-10 font-mono text-xs leading-relaxed text-text-bright">
            {preview}
          </div>
        </div>
        <div className="flex w-full gap-6">
          <Button variant="secondary" size="large" fullWidth>
            Deny
          </Button>
          <Button variant="primary" size="large" fullWidth mark="approve">
            Approve
          </Button>
        </div>
      </div>
    </div>
  );
}
