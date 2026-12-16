# @trigger.dev/linear

## 4.9.10

### Patch Changes

- Updated dependencies:
  - `@trigger.dev/core@4.9.10`

## 4.9.9

### Patch Changes

- Updated dependencies:
  - `@trigger.dev/core@4.9.9`

## 4.9.8

### Patch Changes

- Updated dependencies:
  - `@trigger.dev/core@4.9.8`

## 4.9.7

### Patch Changes

- Updated dependencies:
  - `@trigger.dev/core@4.9.7`

## 4.9.6

### Patch Changes

- Updated dependencies:
  - `@trigger.dev/core@4.9.6`

## 4.9.5

### Patch Changes

- Updated dependencies:
  - `@trigger.dev/core@4.9.5`

## 4.9.4

### Patch Changes

- Updated dependencies:
  - `@trigger.dev/core@4.9.4`

## 4.9.3

### Patch Changes

- Updated dependencies:
  - `@trigger.dev/core@4.9.3`

## 4.9.2

### Patch Changes

- Updated dependencies:
  - `@trigger.dev/core@4.9.2`

## 4.9.1

### Patch Changes

- Updated dependencies:
  - `@trigger.dev/core@4.9.1`

## 4.9.0

### Patch Changes

- Updated dependencies:
  - `@trigger.dev/core@4.9.0`

## 4.8.10

### Patch Changes

- Updated dependencies:
  - `@trigger.dev/core@4.8.10`
  - `@trigger.dev/sdk@4.8.10`

## 4.8.9

### Patch Changes

- Updated dependencies:
  - `@trigger.dev/core@4.8.9`
  - `@trigger.dev/sdk@4.8.9`

## 4.8.8

### Patch Changes

- Updated dependencies:
  - `@trigger.dev/core@4.8.8`
  - `@trigger.dev/sdk@4.8.8`

## 4.8.7

### Patch Changes

- Updated dependencies:
  - `@trigger.dev/sdk@4.8.7`
  - `@trigger.dev/core@4.8.7`

## 4.8.6

### Patch Changes

- Updated dependencies:
  - `@trigger.dev/core@4.8.6`
  - `@trigger.dev/sdk@4.8.6`

## 4.8.5

### Patch Changes

- Updated dependencies:
  - `@trigger.dev/core@4.8.5`
  - `@trigger.dev/sdk@4.8.5`

## 4.8.4

### Patch Changes

- Updated dependencies:
  - `@trigger.dev/sdk@4.8.4`
  - `@trigger.dev/core@4.8.4`

## 4.8.3

### Patch Changes

- Updated dependencies:
  - `@trigger.dev/sdk@4.8.3`
  - `@trigger.dev/core@4.8.3`

## 4.8.2

### Patch Changes

- Updated dependencies:
  - `@trigger.dev/sdk@4.8.2`
  - `@trigger.dev/core@4.8.2`

## 4.8.1

### Patch Changes

- Updated dependencies:
  - `@trigger.dev/core@4.8.1`
  - `@trigger.dev/sdk@4.8.1`

## 4.8.0

### Minor Changes

- Add `@trigger.dev/linear`: turn a `chat.agent` into a Linear agent. Assign it an issue or @mention it, and Linear's agent session becomes a durable Trigger.dev session: the reply posts back to Linear, tool calls show as activities, `linearPlanTool()` keeps the plan Linear shows as a checklist, and approvals are Approve and Deny options that resume the run. ([`1586c4a3f`](https://github.com/triggerdotdev/trigger.dev/commit/1586c4a3f7638837a0615453f6e5b5d9b92491a4))

  ```ts
  import { linear, webhookSource } from "@trigger.dev/linear";

  const linearEvents = webhooks.endpoint.define({
    id: "linear",
    source: webhookSource(),
  });

  export const triage = chat.agent({
    id: "triage",
    channels: [
      linear({
        id: "linear",
        endpoint: linearEvents,
        token: process.env.LINEAR_ACCESS_TOKEN!,
      }),
    ],
    run: async ({ messages, signal, streamText }) =>
      streamText({ model, messages, abortSignal: signal }),
  });
  ```

  The first turn gets the issue's context and earlier comments, images and PDFs in the issue reach the model, a Stop in Linear winds the turn down, and `errorMessage` sets the text a failed turn shows.

### Patch Changes

- Updated dependencies:
  - `@trigger.dev/sdk@4.8.0`
  - `@trigger.dev/core@4.8.0`
