import { createServer, type Server } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { CliApiClient } from "./apiClient.js";

const variables = { NPM_TOKEN: "npm_secret" };

let server: Server | undefined;

afterEach(async () => {
  if (server) {
    server.close();
    await once(server, "close");
    server = undefined;
  }
});

async function serve(routes: Record<string, { status: number; body: unknown }>) {
  const paths: string[] = [];
  server = createServer((request, response) => {
    paths.push(request.url!);
    const route = routes[request.url!] ?? { status: 404, body: "<html>Not Found</html>" };
    response.statusCode = route.status;
    if (typeof route.body === "string") {
      response.setHeader("Content-Type", "text/html");
      response.end(route.body);
    } else {
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify(route.body));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return { client: new CliApiClient(`http://127.0.0.1:${port}`, "tr_dev_test"), paths };
}

describe("CliApiClient.getDeploymentBuildArgs", () => {
  it("reads the build-args path when the server has it", async () => {
    const { client, paths } = await serve({
      "/api/v1/deployments/deployment_1/build-args": { status: 200, body: { variables } },
    });

    const result = await client.getDeploymentBuildArgs("deployment_1");

    expect(result).toEqual({ success: true, data: { variables } });
    expect(paths).toEqual(["/api/v1/deployments/deployment_1/build-args"]);
  });

  it("falls back to the build-env-vars path on a server without build-args", async () => {
    const { client, paths } = await serve({
      "/api/v1/deployments/deployment_1/build-env-vars": { status: 200, body: { variables } },
    });

    const result = await client.getDeploymentBuildArgs("deployment_1");

    expect(result).toEqual({ success: true, data: { variables } });
    expect(paths).toEqual([
      "/api/v1/deployments/deployment_1/build-args",
      "/api/v1/deployments/deployment_1/build-env-vars",
    ]);
  });

  it("does not fall back on other errors", async () => {
    const { client, paths } = await serve({
      "/api/v1/deployments/deployment_1/build-args": {
        status: 403,
        body: { error: "Unauthorized" },
      },
      "/api/v1/deployments/deployment_1/build-env-vars": { status: 200, body: { variables } },
    });

    const result = await client.getDeploymentBuildArgs("deployment_1");

    expect(result).toMatchObject({ success: false, statusCode: 403 });
    expect(paths).toEqual(["/api/v1/deployments/deployment_1/build-args"]);
  });
});
