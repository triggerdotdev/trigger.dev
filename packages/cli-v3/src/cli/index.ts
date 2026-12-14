import { Command } from "commander";
import { configureAnalyzeCommand } from "../commands/analyze.js";
import { configureBuildCommand } from "../commands/build.js";
import { configureDeployCommand } from "../commands/deploy.js";
import { configureDevCommand } from "../commands/dev.js";
import { configureEnvCommand } from "../commands/env.js";
import { configureInitCommand } from "../commands/init.js";
import { configureListProfilesCommand } from "../commands/list-profiles.js";
import { configureLoginCommand } from "../commands/login.js";
import { configureLogoutCommand } from "../commands/logout.js";
import { configurePreviewCommand } from "../commands/preview.js";
import { configureProjectsCommand } from "../commands/projects/index.js";
import { configurePromoteCommand } from "../commands/promote.js";
import { configureRunsCommand } from "../commands/runs/index.js";
import { configureSwitchProfilesCommand } from "../commands/switch.js";
import { configureTasksCommand } from "../commands/tasks/index.js";
import { configureWebhooksCommand } from "../commands/webhooks/index.js";
import { configureUpdateCommand } from "../commands/update.js";
import { configureWhoamiCommand } from "../commands/whoami.js";
import { configureMintTokenCommand } from "../commands/mint-token.js";
import { configureMcpCommand } from "../commands/mcp.js";
import { configureOrgsCommand } from "../commands/orgs/index.js";
import { configureReportCommand } from "../commands/report.js";
import { COMMAND_NAME } from "../consts.js";
import { VERSION } from "../version.js";
import { installExitHandler } from "./common.js";
import { configureInstallMcpCommand } from "../commands/install-mcp.js";
import { configureSkillsCommand } from "../commands/skills.js";

export const program = new Command();

program
  .name(COMMAND_NAME)
  .description("Create, run locally and deploy Trigger.dev tasks and AI agents.")
  .version(VERSION, "-v, --version", "Display the version number");

configureLoginCommand(program);
configureInitCommand(program);
configureDevCommand(program);
configureEnvCommand(program);
configureDeployCommand(program);
configureBuildCommand(program);
configurePromoteCommand(program);
configureWhoamiCommand(program);
configureMintTokenCommand(program);
configureLogoutCommand(program);
configureListProfilesCommand(program);
configureSwitchProfilesCommand(program);
configureUpdateCommand(program);
configurePreviewCommand(program);
configureProjectsCommand(program);
configureOrgsCommand(program);
configureRunsCommand(program);
configureTasksCommand(program);
configureWebhooksCommand(program);
configureAnalyzeCommand(program);
configureMcpCommand(program);
configureReportCommand(program);
configureInstallMcpCommand(program);
configureSkillsCommand(program);

installExitHandler();
