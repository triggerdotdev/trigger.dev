import { GiftIcon } from "@heroicons/react/24/outline";
import { ArrowLeftIcon } from "@heroicons/react/24/solid";
import { BellIcon } from "~/assets/icons/BellIcon";
import { ChainLinkIcon } from "~/assets/icons/ChainLinkIcon";
import { ListCheckedIcon } from "~/assets/icons/ListCheckedIcon";
import { KeyIcon } from "~/assets/icons/KeyIcon";
import { CreditCardIcon } from "~/assets/icons/CreditCardIcon";
import { FolderOpenIcon } from "~/assets/icons/FolderOpenIcon";
import { PadlockIcon } from "~/assets/icons/PadlockIcon";
import { ShieldIcon } from "~/assets/icons/ShieldIcon";
import { UsageIcon } from "~/assets/icons/UsageIcon";
import { RolesIcon } from "~/assets/icons/RolesIcon";
import { SlackIcon } from "~/assets/icons/SlackIcon";
import { SlidersIcon } from "~/assets/icons/SlidersIcon";
import { UserGroupIcon } from "~/assets/icons/UserGroupIcon";
import { VercelLogo } from "~/components/integrations/VercelLogo";
import { useFeatureFlags } from "~/hooks/useFeatureFlags";
import { useFeatures } from "~/hooks/useFeatures";
import { type MatchedOrganization } from "~/hooks/useOrganizations";
import { cn } from "~/utils/cn";
import {
  organizationAccessPath,
  organizationPath,
  organizationProjectsPath,
  organizationRolesPath,
  organizationSettingsPath,
  organizationSlackIntegrationPath,
  organizationSecurityPath,
  organizationSsoPath,
  organizationSupportAccessPath,
  organizationAuditLogPath,
  organizationTeamPath,
  organizationVercelIntegrationPath,
  organizationRedeemCodePath,
  v3BillingLimitsPath,
  v3BillingPath,
  v3PrivateConnectionsPath,
  v3UsagePath,
} from "~/utils/pathBuilder";
import { LinkButton } from "../primitives/Buttons";
import { HelpAndFeedback } from "./HelpAndFeedbackPopover";
import { SideMenuHeader } from "./SideMenuHeader";
import { SideMenuItem } from "./SideMenuItem";
import { useShowSelfServe } from "~/hooks/useShowSelfServe";
import {
  useCurrentPlan,
  useIsUsingAuditLogPlugin,
  useIsUsingCouponsPlugin,
} from "~/routes/_app.orgs.$organizationSlug/route";
import { Paragraph } from "../primitives/Paragraph";
import { Badge } from "../primitives/Badge";
import { NewBadge } from "../FeatureBadges";
import { useHasAdminAccess } from "~/hooks/useUser";

export type BuildInfo = {
  appVersion: string | undefined;
  packageVersion: string;
  buildTimestampSeconds: string | undefined;
  gitSha: string | undefined;
  gitRefName: string | undefined;
};

export function OrganizationSettingsSideMenu({
  organization,
  buildInfo,
  isUsingPlugin,
  isSsoUsingPlugin,
}: {
  organization: MatchedOrganization;
  buildInfo: BuildInfo;
  isUsingPlugin: boolean;
  isSsoUsingPlugin: boolean;
}) {
  const { isManagedCloud, isMcpServerEnabled, hasPrivateConnections } = useFeatures();
  const featureFlags = useFeatureFlags();
  const currentPlan = useCurrentPlan();
  const showSelfServe = useShowSelfServe();
  const isUsingCouponsPlugin = useIsUsingCouponsPlugin();
  const isUsingAuditLogPlugin = useIsUsingAuditLogPlugin();
  const isAdmin = useHasAdminAccess();
  const showBuildInfo = isAdmin || !isManagedCloud;

  return (
    <div
      className={cn(
        "grid h-full grid-rows-[2.5rem_auto_2.5rem] overflow-hidden border-r border-grid-bright bg-background-bright transition"
      )}
    >
      <div className={cn("flex items-center justify-between p-1 transition")}>
        <LinkButton
          variant="minimal/medium"
          LeadingIcon={ArrowLeftIcon}
          to={organizationPath(organization)}
          fullWidth
          textAlignLeft
        >
          <span className="text-text-bright">Back to app</span>
        </LinkButton>
      </div>
      <div className="mb-6 flex grow flex-col gap-4 overflow-y-auto pl-2.5 pr-0 pt-2 scrollbar-gutter-stable scrollbar-thin scrollbar-track-transparent scrollbar-thumb-surface-control">
        <div className="flex flex-col">
          <div className="mb-1">
            <SideMenuHeader title="Organization" />
          </div>
          <SideMenuItem
            name="Settings"
            icon={SlidersIcon}
            activeIconColor="text-text-bright"
            inactiveIconColor="text-text-dimmed"
            to={organizationSettingsPath(organization)}
            data-action="settings"
          />
          {isManagedCloud && (
            <>
              <SideMenuItem
                name="Usage"
                icon={UsageIcon}
                activeIconColor="text-text-bright"
                inactiveIconColor="text-text-dimmed"
                to={v3UsagePath(organization)}
                data-action="usage"
              />
              <SideMenuItem
                name="Billing"
                icon={CreditCardIcon}
                activeIconColor="text-text-bright"
                inactiveIconColor="text-text-dimmed"
                to={v3BillingPath(organization)}
                data-action="billing"
                badge={
                  currentPlan?.v3Subscription?.isPaying ? (
                    <Badge variant="extra-small">{currentPlan?.v3Subscription?.plan?.title}</Badge>
                  ) : undefined
                }
              />
              {showSelfServe ? (
                <SideMenuItem
                  name="Billing limits"
                  icon={BellIcon}
                  activeIconColor="text-text-bright"
                  inactiveIconColor="text-text-dimmed"
                  to={v3BillingLimitsPath(organization)}
                  data-action="billing-limits"
                />
              ) : null}
            </>
          )}
          {isUsingCouponsPlugin && (
            <SideMenuItem
              name="Redeem a code"
              icon={GiftIcon}
              activeIconColor="text-text-bright"
              inactiveIconColor="text-text-dimmed"
              to={organizationRedeemCodePath(organization)}
              data-action="redeem-code"
            />
          )}
          <SideMenuItem
            name="Projects"
            icon={FolderOpenIcon}
            activeIconColor="text-text-bright"
            inactiveIconColor="text-text-dimmed"
            to={organizationProjectsPath(organization)}
            data-action="projects"
          />
          <SideMenuItem
            name="Team"
            icon={UserGroupIcon}
            activeIconColor="text-text-bright"
            inactiveIconColor="text-text-dimmed"
            to={organizationTeamPath(organization)}
            data-action="team"
          />
          <SideMenuItem
            name="Security"
            icon={PadlockIcon}
            activeIconColor="text-text-bright"
            inactiveIconColor="text-text-dimmed"
            to={organizationSecurityPath(organization)}
            data-action="security"
          />
          {isMcpServerEnabled && featureFlags.hasRemoteMcp && (
            <SideMenuItem
              name="Access"
              icon={KeyIcon}
              activeIconColor="text-text-bright"
              inactiveIconColor="text-text-dimmed"
              to={organizationAccessPath(organization)}
              data-action="access"
            />
          )}
          {hasPrivateConnections && (
            <SideMenuItem
              name="Private Connections"
              icon={ChainLinkIcon}
              activeIconColor="text-text-bright"
              inactiveIconColor="text-text-dimmed"
              to={v3PrivateConnectionsPath(organization)}
              data-action="private-connections"
            />
          )}
          {isUsingPlugin && (
            <SideMenuItem
              name="Roles"
              icon={RolesIcon}
              activeIconColor="text-text-bright"
              inactiveIconColor="text-text-dimmed"
              to={organizationRolesPath(organization)}
              data-action="roles"
            />
          )}
          {isSsoUsingPlugin && (
            <SideMenuItem
              name="SSO & Directory Sync"
              icon={PadlockIcon}
              activeIconColor="text-text-bright"
              inactiveIconColor="text-text-dimmed"
              to={organizationSsoPath(organization)}
              data-action="sso"
            />
          )}
          {/* Same rule as the page: flag on, or the org already requires requests or is disallowed. */}
          {isManagedCloud &&
            (featureFlags.supportAccessSettingsEnabled === true ||
              organization.supportAccessMode === "REQUIRES_REQUEST" ||
              organization.supportAccessMode === "DISALLOW") && (
              <SideMenuItem
                name="Support Access"
                icon={ShieldIcon}
                activeIconColor="text-text-bright"
                inactiveIconColor="text-text-dimmed"
                to={organizationSupportAccessPath(organization)}
                data-action="support-access"
              />
            )}
          {/* The plugin (self-hosted has none), and the org's flag, which admins and impersonators
              bypass. Display only: the page checks both itself, also for an admin viewing as a user. */}
          {isUsingAuditLogPlugin && (featureFlags.hasAuditLogsAccess === true || isAdmin) && (
            <SideMenuItem
              name="Audit log"
              icon={ListCheckedIcon}
              activeIconColor="text-text-bright"
              inactiveIconColor="text-text-dimmed"
              to={organizationAuditLogPath(organization)}
              data-action="audit-log"
              badge={<NewBadge />}
            />
          )}
        </div>
        <div className="flex flex-col">
          <div className="mb-1">
            <SideMenuHeader title="Integrations" />
          </div>
          <SideMenuItem
            name="Vercel"
            icon={VercelLogo}
            activeIconColor="text-text-bright"
            inactiveIconColor="text-text-dimmed"
            iconClassName="size-4 ml-[0.15rem]"
            to={organizationVercelIntegrationPath(organization)}
            data-action="integrations"
          />
          <SideMenuItem
            name="Slack"
            icon={SlackIcon}
            activeIconColor="text-text-bright"
            inactiveIconColor="text-text-dimmed"
            iconClassName="size-4 ml-0.5"
            to={organizationSlackIntegrationPath(organization)}
            data-action="integrations"
          />
        </div>
        <div className="flex flex-col gap-1">
          <SideMenuHeader title="App version" />
          <Paragraph variant="extra-small" className="px-2 text-text-dimmed">
            {buildInfo.appVersion || `v${buildInfo.packageVersion}`}
          </Paragraph>
        </div>
        {showBuildInfo && buildInfo.buildTimestampSeconds && (
          <div className="flex flex-col gap-1">
            <SideMenuHeader title="Build timestamp" />
            <Paragraph variant="extra-small" className="px-2 text-text-dimmed">
              {new Date(Number(buildInfo.buildTimestampSeconds) * 1000).toISOString()}
            </Paragraph>
          </div>
        )}
        {showBuildInfo && buildInfo.gitRefName && (
          <div className="flex flex-col gap-1">
            <SideMenuHeader title="Git ref" />
            <Paragraph variant="extra-small" className="px-2 text-text-dimmed">
              <a
                href={`https://github.com/triggerdotdev/trigger.dev/tree/${buildInfo.gitRefName}`}
                target="_blank"
                rel="noopener noreferrer"
                className="transition hover:text-text-bright"
              >
                {buildInfo.gitRefName}
              </a>
            </Paragraph>
          </div>
        )}
        {showBuildInfo && buildInfo.gitSha && (
          <div className="flex flex-col gap-1">
            <SideMenuHeader title="Git sha" />
            <Paragraph variant="extra-small" className="px-2 text-text-dimmed">
              <a
                href={`https://github.com/triggerdotdev/trigger.dev/commit/${buildInfo.gitSha}`}
                target="_blank"
                rel="noopener noreferrer"
                className="transition hover:text-text-bright"
              >
                {buildInfo.gitSha.slice(0, 9)}
              </a>
            </Paragraph>
          </div>
        )}
      </div>
      <div className="flex w-full items-center justify-between border-t border-grid-bright p-1">
        <HelpAndFeedback organizationId={organization.id} />
      </div>
    </div>
  );
}
