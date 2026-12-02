import { useState } from "react";
import { JsonPropertiesBlock } from "~/components/code/JsonPropertiesBlock";
import { TextArea } from "~/components/primitives/TextArea";
import { StoryPage, StorySection } from "../storybook/StoryKit";

const webhookProperties = JSON.stringify(
  {
    id: "live-meeting-5",
    action: JSON.stringify({
      type: "meeting.speech",
      event: {
        data: {
          words: [
            {
              text: "using",
              start_timestamp: { relative: 1.4593 },
              end_timestamp: { relative: 1.3793 },
            },
            {
              text: "webhooks",
              start_timestamp: { relative: 2.0993 },
              end_timestamp: { relative: 2.0193 },
            },
          ],
          participant: { id: 100, name: "Meeting Bot", is_host: true, platform: "desktop" },
        },
      },
      bot: { id: "bot_1a2b3c", metadata: JSON.stringify({ region: "us-east-1" }) },
    }),
  },
  null,
  2
);

const plainProperties = JSON.stringify(
  {
    userId: "user_123",
    plan: "pro",
    retries: 3,
    tags: ["billing", "email"],
    active: true,
    note: null,
  },
  null,
  2
);

const largeProperties = JSON.stringify(
  Object.fromEntries(
    Array.from({ length: 300 }, (_, i) => [
      `attr_${i + 1}`,
      JSON.stringify(
        Array.from({ length: 100 }, (_, j) => ({
          text: `word${j}`,
          start: j * 0.1,
          end: j * 0.1 + 0.05,
        }))
      ),
    ])
  ),
  null,
  2
);

export default function Story() {
  const [pasted, setPasted] = useState(webhookProperties);

  return (
    <StoryPage
      title="JSON properties"
      componentNames={["JsonPropertiesBlock.tsx"]}
      description="Span properties with a Pretty / Raw switch. Pretty unpacks values that hold JSON text into a tree you can open and close. The switch is kept in the URL, so every block on this page changes together."
    >
      <StorySection
        title="Try your own"
        description="Paste a span's properties (a JSON object). Anything that isn't a JSON object or array falls back to the plain code block."
      >
        <div className="grid max-w-5xl grid-cols-1 gap-4 lg:grid-cols-2">
          <TextArea
            rows={16}
            value={pasted}
            onChange={(e) => setPasted(e.target.value)}
            aria-label="Span properties JSON"
            className="font-mono text-xs"
            spellCheck={false}
          />
          <JsonPropertiesBlock rowTitle="Properties" code={pasted} />
        </div>
      </StorySection>

      <StorySection
        title="Webhook body stored as text"
        description="JSON inside a string, with more JSON inside that. Each unpacked value gets a JSON string badge."
      >
        <div className="max-w-xl">
          <JsonPropertiesBlock rowTitle="Properties" code={webhookProperties} />
        </div>
      </StorySection>

      <StorySection
        title="No JSON text inside"
        description="Pretty is still a tree you can open and close."
      >
        <div className="max-w-xl">
          <JsonPropertiesBlock rowTitle="Properties" code={plainProperties} />
        </div>
      </StorySection>

      <StorySection
        title="Large payload"
        description="300 attributes, each a JSON string of 100 objects. Nodes with more than 20 children start closed."
      >
        <div className="max-w-xl">
          <JsonPropertiesBlock rowTitle="Properties" code={largeProperties} />
        </div>
      </StorySection>

      <StorySection title="Not a JSON object" description="No switch: shown as a plain code block.">
        <div className="max-w-xl">
          <JsonPropertiesBlock rowTitle="Properties" code={`"just a string"`} />
        </div>
      </StorySection>
    </StoryPage>
  );
}
