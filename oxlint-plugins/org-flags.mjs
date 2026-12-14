/**
 * oxlint plugin: trigger-flags. An organization's flags are read through `orgFlags(org)`
 * (apps/webapp/app/v3/featureFlags.server.ts), which adds flag rule values from the plugin, if
 * one is loaded, under the org's stored overrides. Reading `org.featureFlags` directly skips them.
 * Scoped to apps/webapp/app via .oxlintrc.json overrides.
 *
 * Allowed without a comment: the `featureFlags` value of an object that is handed straight to
 * `orgFlags({ id, featureFlags })` or passed as `org: { id, featureFlags }` (to `flag()`), so a
 * row fetched without its id can still be resolved.
 */

// Files that read the stored value on purpose, one reason each.
const ALLOWED_FILES = [
  // orgFlags itself.
  ["apps/webapp/app/v3/featureFlags.server.ts", "defines orgFlags"],
  // The flag write service: diffs the stored overrides it replaces.
  ["apps/webapp/app/v3/featureFlagWrites.server.ts", "override writer"],
  // Writes computeOnly with jsonb_set and compares against the value it is about to change.
  ["apps/webapp/app/v3/computeOnlyFlag.server.ts", "computeOnly writer"],
  // The org override admin API: reads and writes the stored overrides.
  ["apps/webapp/app/routes/admin.api.v1.orgs.$organizationId.feature-flags.ts", "override writer"],
  ["apps/webapp/app/routes/admin.api.v2.orgs.$organizationId.feature-flags.ts", "override writer"],
  // Reads deployKeysBuildEnvVarsOnlyFrom only: server-set and globally locked, never a rule value.
  ["apps/webapp/app/v3/buildEnvVarsCutoff.server.ts", "globally locked key"],
  // Reads archiveStoreEnabled only: archive routing, in STORED_ONLY_FLAGS.
  ["apps/webapp/app/v3/utils/archiveStoreEnabled.server.ts", "stored-only key"],
  // Client side: the root loader's set, already resolved on the server.
  ["apps/webapp/app/hooks/useFeatureFlags.ts", "reads the root loader's resolved flags"],
];

function isAllowedFile(filename) {
  const normalized = (filename ?? "").replaceAll("\\", "/");
  // Tests build org rows and assert on the stored value they wrote.
  if (/\.test\.tsx?$/.test(normalized)) return true;
  return ALLOWED_FILES.some(([path]) => normalized.endsWith(path));
}

function isFeatureFlagsKey(node) {
  if (!node) return false;
  if (node.type === "Identifier") return node.name === "featureFlags";
  return node.type === "Literal" && node.value === "featureFlags";
}

function propertyKeyIs(property, name) {
  const key = property.key;
  if (!key) return false;
  if (key.type === "Identifier" && !property.computed) return key.name === name;
  return key.type === "Literal" && key.value === name;
}

// Wrappers a value passes through on its way to a property or argument.
const TRANSPARENT = new Set([
  "ChainExpression",
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "AwaitExpression",
  "LogicalExpression",
  "ConditionalExpression",
  "ParenthesizedExpression",
]);

function climb(node) {
  let current = node;
  while (current.parent && TRANSPARENT.has(current.parent.type)) current = current.parent;
  return current;
}

/** `{ featureFlags: <node> }` that is orgFlags' argument or the value of an `org` property or variable. */
function isOrgFlagsInput(member) {
  const value = climb(member);
  const property = value.parent;
  if (property?.type !== "Property" || property.value !== value) return false;
  if (!propertyKeyIs(property, "featureFlags")) return false;

  const object = climb(property.parent);
  const holder = object.parent;
  if (!holder) return false;
  if (holder.type === "CallExpression") {
    return (
      holder.arguments[0] === object &&
      holder.callee.type === "Identifier" &&
      holder.callee.name === "orgFlags"
    );
  }
  if (holder.type === "Property") return holder.value === object && propertyKeyIs(holder, "org");
  if (holder.type === "VariableDeclarator") {
    return holder.init === object && holder.id.type === "Identifier" && holder.id.name === "org";
  }
  return false;
}

/** @type {import("eslint").Rule.RuleModule} */
const noRawOrgFlags = {
  meta: {
    type: "problem",
    docs: {
      description: "Read an organization's flags through orgFlags(org), not org.featureFlags.",
    },
    messages: {
      raw: "Read an organization's flags with orgFlags(org) from ~/v3/featureFlags.server: `.featureFlags` is the stored value and misses flag rule values. Writers and other deliberate stored reads go in the allowed list in oxlint-plugins/org-flags.mjs or get an oxlint-disable comment with the reason.",
    },
    schema: [],
  },
  create(context) {
    if (isAllowedFile(context.filename)) return {};
    return {
      MemberExpression(node) {
        if (!isFeatureFlagsKey(node.property)) return;
        if (node.parent?.type === "AssignmentExpression" && node.parent.left === node) return;
        if (isOrgFlagsInput(node)) return;
        context.report({ node, messageId: "raw" });
      },
      // `const { featureFlags } = org` and `({ featureFlags }) => ...` read the stored value too.
      ObjectPattern(node) {
        for (const property of node.properties) {
          if (property.type === "Property" && propertyKeyIs(property, "featureFlags")) {
            context.report({ node: property, messageId: "raw" });
          }
        }
      },
    };
  },
};

/** @type {import("eslint").ESLint.Plugin} */
const plugin = {
  meta: { name: "trigger-flags" },
  rules: {
    "no-raw-org-flags": noRawOrgFlags,
  },
};

export default plugin;
