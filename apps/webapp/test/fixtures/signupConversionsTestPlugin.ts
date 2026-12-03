import type { SignupConversionsPlugin } from "@trigger.dev/plugins";

/** A real plugin module for loader tests. */
const plugin: SignupConversionsPlugin = {
  create() {
    return {
      onSignupPage: async () => ({ jobs: [{ id: "f1", payload: {}, setCookie: "fixture=1" }] }),
      sendJob: async () => {},
    };
  },
};

export default plugin;
