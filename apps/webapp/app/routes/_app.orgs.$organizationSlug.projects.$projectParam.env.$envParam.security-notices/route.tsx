import { CheckCircleIcon, ExclamationTriangleIcon } from "@heroicons/react/20/solid";
import { Form, useNavigation } from "@remix-run/react";
import type { SecurityNotice, SecurityNoticeEnvironment } from "@trigger.dev/plugins";
import { typedjson, useTypedLoaderData } from "remix-typedjson";
import { z } from "zod";
import { InlineCode } from "~/components/code/InlineCode";
import { EnvironmentCombo } from "~/components/environments/EnvironmentLabel";
import {
  MainHorizontallyCenteredContainer,
  PageBody,
  PageContainer,
} from "~/components/layout/AppLayout";
import { Badge } from "~/components/primitives/Badge";
import { Button, LinkButton } from "~/components/primitives/Buttons";
import { DateTime } from "~/components/primitives/DateTime";
import { Header2, Header3 } from "~/components/primitives/Headers";
import { NavBar, PageTitle } from "~/components/primitives/PageHeader";
import { Paragraph } from "~/components/primitives/Paragraph";
import { TextLink } from "~/components/primitives/TextLink";
import { useOrganization } from "~/hooks/useOrganizations";
import { useProject } from "~/hooks/useProject";
import { ROOT_API_KEY_PARAM } from "~/routes/_app.orgs.$organizationSlug.projects.$projectParam.env.$envParam.apikeys/ApiKeyActions";
import { prisma } from "~/db.server";
import { redirectWithErrorMessage, redirectWithSuccessMessage } from "~/models/message.server";
import { logger } from "~/services/logger.server";
import { resolveProjectAuthScope } from "~/services/projectAuthScope.server";
import { dashboardAction, dashboardLoader } from "~/services/routeBuilders/dashboardBuilder";
import {
  canSeeSecurityNotices,
  getSecurityNoticesController,
} from "~/services/securityNotices.server";
import { cn } from "~/utils/cn";
import {
  EnvironmentParamSchema,
  v3ApiKeyPath,
  v3ApiKeysPath,
  v3EnvironmentVariablesPath,
  v3SecurityNoticesPath,
} from "~/utils/pathBuilder";

/** The project scope, or a 404 unless the plugin is loaded and the user is an Owner or Admin. */
async function requireNoticeScope(params: z.infer<typeof EnvironmentParamSchema>, userId: string) {
  const controller = await getSecurityNoticesController();
  const project = controller
    ? await prisma.project.findFirst({
        where: {
          slug: params.projectParam,
          deletedAt: null,
          organization: { slug: params.organizationSlug, members: { some: { userId } } },
        },
        select: { id: true, organizationId: true },
      })
    : null;
  const scope = project
    ? { organizationId: project.organizationId, projectId: project.id, userId }
    : null;
  if (!controller || !scope || !(await canSeeSecurityNotices(scope))) {
    throw new Response("Not Found", { status: 404 });
  }
  return { controller, scope };
}

export const loader = dashboardLoader(
  {
    params: EnvironmentParamSchema,
    context: (params) => resolveProjectAuthScope(params.organizationSlug, params.projectParam),
  },
  async ({ params, user }) => {
    const { controller, scope } = await requireNoticeScope(params, user.id);
    const notices = await controller.listForProject(scope);
    // Step 1 points at a key the user can see: an environment whose secret key is hidden needs an API key.
    const hidden = await prisma.runtimeEnvironment.findMany({
      where: { projectId: scope.projectId, rootApiKeyHiddenAt: { not: null } },
      select: { id: true },
    });
    // Another member's development environment: its links would open the viewer's own dev environment.
    const othersDev = await prisma.runtimeEnvironment.findMany({
      where: {
        projectId: scope.projectId,
        type: "DEVELOPMENT",
        orgMember: { userId: { not: user.id } },
      },
      select: {
        id: true,
        orgMember: { select: { user: { select: { name: true, email: true } } } },
      },
    });
    const devEnvironmentOwners = Object.fromEntries(
      othersDev.map((e) => [e.id, e.orgMember?.user.name ?? e.orgMember?.user.email ?? "its owner"])
    );
    return typedjson({
      notices,
      hiddenRootKeyEnvironmentIds: hidden.map((e) => e.id),
      devEnvironmentOwners,
    });
  }
);

const ActionSchema = z.object({
  intent: z.literal("mark-handled"),
  noticeEnvironmentId: z.string().min(1),
});

export const action = dashboardAction(
  {
    params: EnvironmentParamSchema,
    context: (params) => resolveProjectAuthScope(params.organizationSlug, params.projectParam),
  },
  async ({ request, params, user }) => {
    const path = v3SecurityNoticesPath(
      { slug: params.organizationSlug },
      { slug: params.projectParam },
      { slug: params.envParam }
    );

    const parsed = ActionSchema.safeParse(Object.fromEntries(await request.formData()));
    if (!parsed.success) {
      return redirectWithErrorMessage(path, request, "Invalid request");
    }

    const { controller, scope } = await requireNoticeScope(params, user.id);
    const { noticeEnvironmentId } = parsed.data;
    const result = await controller.acknowledge({ ...scope, noticeEnvironmentId });
    if (!result.ok) {
      return redirectWithErrorMessage(path, request, "That notice no longer exists");
    }

    logger.info("Security notice marked as handled", { ...scope, noticeEnvironmentId });
    return redirectWithSuccessMessage(path, request, "Marked as handled");
  }
);

export default function Page() {
  const { notices, hiddenRootKeyEnvironmentIds, devEnvironmentOwners } =
    useTypedLoaderData<typeof loader>();

  return (
    <PageContainer>
      <NavBar>
        <PageTitle title="Security notices" />
      </NavBar>
      <PageBody>
        <MainHorizontallyCenteredContainer className="flex max-w-3xl flex-col gap-10 py-6">
          {notices.length === 0 ? (
            <Paragraph>There are no security notices for this project.</Paragraph>
          ) : (
            notices.map((notice) => (
              <Notice
                key={notice.id}
                notice={notice}
                hiddenRootKeyEnvironmentIds={hiddenRootKeyEnvironmentIds}
                devEnvironmentOwners={devEnvironmentOwners}
              />
            ))
          )}
        </MainHorizontallyCenteredContainer>
      </PageBody>
    </PageContainer>
  );
}

function Notice({
  notice,
  hiddenRootKeyEnvironmentIds,
  devEnvironmentOwners,
}: {
  notice: SecurityNotice;
  hiddenRootKeyEnvironmentIds: string[];
  devEnvironmentOwners: Record<string, string>;
}) {
  return (
    <section className="flex flex-col gap-4">
      <div className="flex flex-col gap-2">
        <Header2>{notice.title}</Header2>
        {notice.summary
          .split(/\n\s*\n/)
          .map((p) => p.trim())
          .filter(Boolean)
          .map((paragraph, i) => (
            <Paragraph key={i} variant="small" className="whitespace-pre-line">
              <WithLocalTimes text={paragraph} />
            </Paragraph>
          ))}
        {notice.detailsUrl && (
          <Paragraph variant="small">
            <TextLink href={notice.detailsUrl} target="_blank" rel="noreferrer">
              Read the full details
            </TextLink>
          </Paragraph>
        )}
      </div>
      {notice.environments.map((env) => (
        <AffectedEnvironment
          key={env.id}
          env={env}
          rootKeyHidden={hiddenRootKeyEnvironmentIds.includes(env.environmentId)}
          devOwner={devEnvironmentOwners[env.environmentId]}
        />
      ))}
    </section>
  );
}

/** Deadlines in a summary are written in UTC ("2026-12-05 14:30 UTC"); show them in local time. */
const UTC_TIMESTAMP = /(\d{4}-\d{2}-\d{2} \d{2}:\d{2}) UTC/g;

function WithLocalTimes({ text }: { text: string }) {
  // split with a capture group puts each timestamp at the odd indexes.
  return (
    <>
      {text
        .split(UTC_TIMESTAMP)
        .map((part, i) =>
          i % 2 === 1 ? (
            <DateTime key={i} date={`${part.replace(" ", "T")}:00Z`} includeSeconds={false} />
          ) : (
            part
          )
        )}
    </>
  );
}

function StepStatus({ done, label }: { done: boolean; label: string }) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 text-xs font-medium",
        done ? "text-success" : "text-warning"
      )}
    >
      {done ? (
        <CheckCircleIcon className="size-4" />
      ) : (
        <ExclamationTriangleIcon className="size-4" />
      )}
      {label}
    </span>
  );
}

function ApiKeyStatus({ env }: { env: SecurityNoticeEnvironment }) {
  switch (env.apiKeyStatus) {
    case "exposed":
      return <StepStatus done={false} label="Exposed key still works" />;
    case "grace":
      return <StepStatus done={false} label="Regenerated, exposed key still works" />;
    case "quarantined":
      return <StepStatus done={false} label="Exposed key can still trigger tasks" />;
    case "revoked":
      return <StepStatus done label="Exposed key revoked" />;
  }
}

/** Step 1: what to do about the exposed key itself, which depends on what it can still do. */
function ReplaceKeyStep({
  env,
  rootKeyHidden,
}: {
  env: SecurityNoticeEnvironment;
  rootKeyHidden: boolean;
}) {
  const organization = useOrganization();
  const project = useProject();
  const environmentForPath = { slug: env.environmentSlug };
  const key = env.exposedApiKey;
  // A build's deploy key: Trigger.dev made it for one deploy, and it has no page of its own.
  const deployKey = key?.issuedBy === "SYSTEM";

  const title = deployKey
    ? `1. Remove the deploy key ending ${key.lastFour} from where it was published`
    : key
      ? `1. Replace the API key "${key.name}" (ending ${key.lastFour})`
      : env.apiKeyStatus === "exposed" || env.apiKeyStatus === "grace"
        ? "1. Regenerate the secret API key"
        : "1. Switch to the new secret API key";

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-start justify-between gap-2">
        <Paragraph variant="small/bright" className="min-w-0 break-words">
          {title}
        </Paragraph>
        <span className="shrink-0">
          <ApiKeyStatus env={env} />
        </span>
      </div>
      <Paragraph variant="small">
        {deployKey ? (
          <>
            Trigger.dev made this key for one deploy, so there&apos;s nothing to replace. Remove it
            from the repository and its history, and from any build logs that printed it.
          </>
        ) : key ? (
          env.apiKeyStatus === "revoked" ? (
            <>
              The exposed key no longer works. Create a new API key and switch to it wherever this
              one was used.
            </>
          ) : (
            <>
              Create a new API key and switch to it wherever this one is used, then revoke this key.
            </>
          )
        ) : env.apiKeyStatus === "exposed" || env.apiKeyStatus === "grace" ? (
          <>
            Do this first and choose &quot;Revoke the previous key immediately&quot;, then update{" "}
            <InlineCode>TRIGGER_SECRET_KEY</InlineCode> wherever you trigger tasks from.
          </>
        ) : env.apiKeyStatus === "quarantined" ? (
          <>
            We replaced the key. Set <InlineCode>TRIGGER_SECRET_KEY</InlineCode> to{" "}
            <UsableKey rootKeyHidden={rootKeyHidden} /> wherever you trigger tasks from, then revoke
            the previous key.
          </>
        ) : (
          <>
            The exposed key no longer works. Set <InlineCode>TRIGGER_SECRET_KEY</InlineCode> to{" "}
            <UsableKey rootKeyHidden={rootKeyHidden} /> wherever you trigger tasks from.
          </>
        )}
      </Paragraph>
      {env.apiKeyStatus === "quarantined" && env.apiKeyGraceEndsAt && (
        <Paragraph variant="small" className="text-warning">
          Until <DateTime date={env.apiKeyGraceEndsAt} includeSeconds={false} /> the exposed key can
          trigger tasks, but can&apos;t read runs, environment variables or anything else. Then it
          stops working.{deployKey ? null : " Revoke it to stop it now."}
        </Paragraph>
      )}
      {env.apiKeyStatus === "grace" && env.apiKeyGraceEndsAt && (
        <Paragraph variant="small" className="text-warning">
          The exposed key still works until{" "}
          <DateTime date={env.apiKeyGraceEndsAt} includeSeconds={false} />. Regenerate again with
          &quot;Revoke the previous key immediately&quot; to stop it now.
        </Paragraph>
      )}
      <div>
        <LinkButton
          variant="secondary/small"
          to={
            key && !deployKey
              ? v3ApiKeyPath(organization, project, environmentForPath, key.id)
              : env.apiKeyStatus === "quarantined"
                ? v3ApiKeyPath(organization, project, environmentForPath, ROOT_API_KEY_PARAM)
                : v3ApiKeysPath(organization, project, environmentForPath)
          }
        >
          {env.apiKeyStatus === "quarantined" && !deployKey
            ? "Revoke on the API keys page"
            : "Go to API keys"}
        </LinkButton>
      </div>
    </div>
  );
}

/** A key the user can copy: the new secret key is hidden in newer environments. */
function UsableKey({ rootKeyHidden }: { rootKeyHidden: boolean }) {
  return rootKeyHidden ? (
    <>an API key you create on the API keys page (this environment&apos;s secret key is hidden)</>
  ) : (
    <>the new secret key from the API keys page, or an API key you create there</>
  );
}

function AffectedEnvironment({
  env,
  rootKeyHidden,
  devOwner,
}: {
  env: SecurityNoticeEnvironment;
  rootKeyHidden: boolean;
  /** Set when this is another member's development environment, which only they can open. */
  devOwner?: string;
}) {
  const organization = useOrganization();
  const project = useProject();
  const navigation = useNavigation();
  const environmentForPath = { slug: env.environmentSlug };
  const environment = { type: env.environmentType, branchName: env.branchName } as Parameters<
    typeof EnvironmentCombo
  >[0]["environment"];
  const isMarking = navigation.formData?.get("noticeEnvironmentId") === env.id;

  return (
    <div className="flex flex-col gap-4 rounded-md border border-grid-bright bg-background-bright p-4">
      <div className="flex items-center justify-between gap-2">
        <Header3>
          <EnvironmentCombo
            environment={environment}
            className="text-base"
            iconClassName="size-5"
          />
        </Header3>
        {env.acknowledgedAt ? (
          <Badge variant="extra-small">Handled</Badge>
        ) : (
          <Badge variant="extra-small" className="system-mono-label text-error">
            Action needed
          </Badge>
        )}
      </div>

      <Paragraph variant="small">
        Exposed on <DateTime date={env.exposedAt} includeTime />. Treat{" "}
        {env.exposedApiKey ? "this API key" : "this environment's secret API key"} and every
        environment variable in the environment as exposed.
      </Paragraph>

      {devOwner ? (
        <Paragraph variant="small">
          This is {devOwner}&apos;s development environment, so only they can replace its key and
          rotate its variables. Make sure they have, then mark it as handled.
        </Paragraph>
      ) : (
        <>
          <ReplaceKeyStep env={env} rootKeyHidden={rootKeyHidden} />

          <div className="flex flex-col gap-2">
            <Paragraph variant="small/bright">
              2. Rotate every secret in this environment&apos;s variables
            </Paragraph>
            <Paragraph variant="small">
              Revoke each value at the service that issued it, create a new one, then update it on
              the environment variables page. Changing a value in Trigger.dev doesn't revoke the old
              one.
            </Paragraph>
            <div>
              <LinkButton
                variant="secondary/small"
                to={v3EnvironmentVariablesPath(organization, project, environmentForPath)}
              >
                Go to environment variables
              </LinkButton>
            </div>
          </div>
        </>
      )}

      <div className="flex items-center justify-between gap-2 border-t border-grid-bright pt-3">
        {env.acknowledgedAt ? (
          <Paragraph variant="small">
            Marked as handled
            {env.acknowledgedBy
              ? ` by ${env.acknowledgedBy.name ?? env.acknowledgedBy.email}`
              : ""}{" "}
            on <DateTime date={env.acknowledgedAt} includeTime />.
          </Paragraph>
        ) : (
          <>
            <Paragraph variant="small">
              3. When you've finished, mark this environment as handled to clear the banner.
            </Paragraph>
            <Form method="post">
              <input type="hidden" name="intent" value="mark-handled" />
              <input type="hidden" name="noticeEnvironmentId" value={env.id} />
              <Button
                type="submit"
                variant="primary/small"
                isLoading={isMarking}
                disabled={navigation.state === "submitting"}
              >
                {isMarking ? "Marking…" : "Mark as handled"}
              </Button>
            </Form>
          </>
        )}
      </div>
    </div>
  );
}
