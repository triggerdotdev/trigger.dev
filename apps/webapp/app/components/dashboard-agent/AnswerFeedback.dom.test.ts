// @vitest-environment jsdom
import type { UIMessage } from "@ai-sdk/react";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Button } from "~/components/primitives/Buttons";
import { OperatingSystemContextProvider } from "~/components/primitives/OperatingSystemProvider";
import { ShortcutsProvider } from "~/components/primitives/ShortcutsProvider";
import { DashboardAgentTurns } from "./DashboardAgentMessages";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const message = (id: string, role: string, text: string) =>
  ({ id, role, parts: [{ type: "text", text }] }) as unknown as UIMessage;

const ACTION_PATH = "/resources/agent";

let container: HTMLElement;
let root: Root;
let posts: Record<string, string>[];
let toasts: Array<{ variant: string; message: string }>;
let responses: Array<boolean | "html" | Promise<boolean>>;

beforeEach(() => {
  posts = [];
  responses = [];
  toasts = [];
  vi.spyOn(toast, "custom").mockImplementation(((render: (id: string) => unknown) => {
    const { variant, message } = (render("t") as { props: (typeof toasts)[number] }).props;
    toasts.push({ variant, message });
    return "t";
  }) as unknown as typeof toast.custom);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      posts.push(Object.fromEntries((init.body as FormData).entries()) as Record<string, string>);
      const ok = await (responses.shift() ?? true);
      if (ok === "html") return new Response("<html></html>");
      return ok
        ? new Response(JSON.stringify({ ok: true, recorded: true }))
        : new Response("{}", { status: 500 });
    })
  );
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function mount(
  messages: UIMessage[],
  activity: "working" | null = null,
  extra?: ReturnType<typeof createElement>
) {
  await act(async () => {
    root.render(
      createElement(
        OperatingSystemContextProvider,
        { platform: "mac" },
        createElement(
          ShortcutsProvider,
          null,
          createElement(DashboardAgentTurns, {
            messages,
            activity,
            onIntent: () => {},
            feedback: { chatId: "chat_1", actionPath: ACTION_PATH },
          }),
          extra
        )
      )
    );
  });
}

const button = (label: string) =>
  container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const buttonByText = (text: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
    b.textContent?.trim().startsWith(text)
  );
const typeComment = (value: string) =>
  act(async () => {
    const textarea = document.querySelector<HTMLTextAreaElement>("textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      textarea,
      value
    );
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
const click = (el: HTMLElement | null | undefined) => act(async () => el!.click());
const pressed = (label: string) => button(label)?.getAttribute("aria-pressed");
const thanks = () => /thank/i.test(document.body.textContent ?? "");
const SUCCESS = { variant: "success", message: "Thanks for your feedback!" };
const dialog = () => document.querySelector("[role=dialog]");
const escape = () =>
  act(async () => {
    (dialog() ?? document.body).dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true })
    );
  });

const answer = [message("a1", "assistant", "FIRST"), message("a2", "assistant", "SECOND")];

describe("answer feedback", () => {
  it("thumbs up posts the series' last message id and shows no thanks line", async () => {
    await mount(answer);
    await click(button("Good answer"));
    expect(posts).toEqual([
      { intent: "rate", chatId: "chat_1", messageId: "a2", kind: "rating", rating: "up" },
    ]);
    expect(thanks()).toBe(false);
    expect(toasts).toEqual([SUCCESS]);
    expect(pressed("Good answer")).toBe("true");
    expect(button("Good answer")!.className).toContain("opacity-0");
  });

  it("thumbs down posts the rating right away and opens the dialog", async () => {
    await mount(answer);
    await click(button("Bad answer"));
    expect(toasts).toEqual([]);
    expect(posts).toMatchObject([{ kind: "rating", rating: "down" }]);
    expect(dialog()?.textContent).toContain("What went wrong?");
  });

  it("submit sends reason ids in selection order and the trimmed comment", async () => {
    await mount(answer);
    await click(button("Bad answer"));
    await click(buttonByText("Other"));
    await click(buttonByText("Not helpful"));
    const textarea = document.querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      set.call(textarea, "  too vague  ");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(buttonByText("Submit feedback"));
    expect(posts[1]).toEqual({
      intent: "rate",
      chatId: "chat_1",
      messageId: "a2",
      kind: "details",
      rating: "down",
      reasons: JSON.stringify(["other", "not_helpful"]),
      comment: "too vague",
    });
    expect(dialog()).toBeNull();
    expect(pressed("Bad answer")).toBe("true");
    expect(toasts).toEqual([SUCCESS]);
  });

  it("submit with nothing selected omits reasons and comment", async () => {
    await mount(answer);
    await click(button("Bad answer"));
    await click(buttonByText("Submit feedback"));
    expect(posts[1]).toMatchObject({ kind: "details", rating: "down" });
    expect(posts[1]).not.toHaveProperty("reasons");
    expect(posts[1]).not.toHaveProperty("comment");
  });

  it.each([
    ["Cancel", () => click(buttonByText("Cancel"))],
    ["the X", () => click(buttonByText("Close"))],
    ["Escape", () => escape()],
    [
      "an overlay click",
      () =>
        act(async () => {
          const overlay = document.querySelector("[data-state=open][class*=bg-background-dimmed]")!;
          overlay.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
          overlay.dispatchEvent(new MouseEvent("pointerup", { bubbles: true }));
          overlay.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        }),
    ],
  ])("%s closes the dialog, sends nothing and keeps thumbs down selected", async (_, close) => {
    await mount(answer);
    await click(button("Bad answer"));
    await close();
    expect(posts).toHaveLength(1);
    expect(dialog()).toBeNull();
    expect(pressed("Bad answer")).toBe("true");
    expect(document.activeElement).toBe(button("Bad answer"));
  });

  it("switching sends previousRating; re-clicking the selected up sends nothing", async () => {
    await mount(answer);
    await click(button("Good answer"));
    await click(button("Good answer"));
    expect(posts).toHaveLength(1);
    await click(button("Bad answer"));
    expect(posts[1]).toMatchObject({ rating: "down", previousRating: "up" });
  });

  it("has no thumbs on user or in-progress series, but keeps them on earlier ones", async () => {
    await mount(
      [
        message("a1", "assistant", "SETTLED"),
        message("u1", "user", "question"),
        message("a2", "assistant", "IN_PROGRESS"),
      ],
      "working"
    );
    expect(container.querySelectorAll('button[aria-label="Good answer"]')).toHaveLength(1);
  });

  it("reverts the selection when the rating post fails", async () => {
    let fail!: (ok: boolean) => void;
    responses = [new Promise<boolean>((resolve) => (fail = resolve))];
    await mount(answer);
    await click(button("Good answer"));
    expect(pressed("Good answer")).toBe("true");
    await act(async () => fail(false));
    expect(pressed("Good answer")).toBe("false");
  });

  it("does not revert a selection a later post confirmed", async () => {
    let failFirst!: (ok: boolean) => void;
    responses = [new Promise<boolean>((resolve) => (failFirst = resolve)), true, true];
    await mount(answer);
    await click(button("Good answer"));
    await click(button("Bad answer"));
    await click(button("Good answer"));
    await act(async () => failFirst(false));
    expect(pressed("Good answer")).toBe("true");
  });

  it("keeps the rating, open dialog and original message id when the series grows", async () => {
    await mount([message("a1", "assistant", "FIRST")]);
    await click(button("Bad answer"));
    await typeComment("draft");
    await mount([...answer, message("a3", "assistant", "THIRD")]);
    expect(pressed("Bad answer")).toBe("true");
    expect(document.querySelector("textarea")?.value).toBe("draft");
    await click(button("Good answer"));
    expect(posts[1]).toMatchObject({ messageId: "a1", rating: "up", previousRating: "down" });
  });

  it("keeps the open dialog and its contents while the series streams", async () => {
    await mount(answer);
    await click(button("Bad answer"));
    await click(buttonByText("Other"));
    await typeComment("draft");
    await mount(answer, "working");
    expect(button("Bad answer")).toBeNull();
    expect(dialog()).not.toBeNull();
    expect(document.querySelector("textarea")?.value).toBe("draft");
    expect(buttonByText("Other")?.getAttribute("aria-pressed")).toBe("true");
    await mount(answer);
    expect(dialog()).not.toBeNull();
    expect(document.querySelector("textarea")?.value).toBe("draft");
    expect(buttonByText("Other")?.getAttribute("aria-pressed")).toBe("true");
    expect(posts).toHaveLength(1);
  });

  it("ends unrated when both overlapping rating requests fail", async () => {
    let failUp!: (ok: boolean) => void;
    let failDown!: (ok: boolean) => void;
    responses = [
      new Promise<boolean>((resolve) => (failUp = resolve)),
      new Promise<boolean>((resolve) => (failDown = resolve)),
    ];
    await mount(answer);
    await click(button("Good answer"));
    await click(button("Bad answer"));
    await act(async () => failDown(false));
    await act(async () => failUp(false));
    expect(pressed("Good answer")).toBe("false");
    expect(pressed("Bad answer")).toBe("false");
  });

  it("keeps a rating the server accepted when an older request fails later", async () => {
    let failRating!: (ok: boolean) => void;
    responses = [new Promise<boolean>((resolve) => (failRating = resolve)), true, false];
    await mount(answer);
    await click(button("Bad answer"));
    await click(buttonByText("Submit feedback"));
    await act(async () => failRating(false));
    expect(pressed("Bad answer")).toBe("true");
    await click(button("Good answer"));
    expect(pressed("Bad answer")).toBe("true");
  });

  it("drops a details response from a dialog that was replaced", async () => {
    let finish!: (ok: boolean) => void;
    responses = [true, new Promise<boolean>((resolve) => (finish = resolve)), true, true];
    await mount(answer);
    await click(button("Bad answer"));
    await click(buttonByText("Submit feedback"));
    await click(button("Good answer"));
    await click(button("Bad answer"));
    await act(async () => finish(true));
    expect(dialog()).not.toBeNull();
  });

  it("treats a 200 response that is not the JSON acknowledgement as a failure", async () => {
    responses = ["html"];
    await mount(answer);
    await click(button("Good answer"));
    expect(pressed("Good answer")).toBe("false");
  });

  it("has no thumbs without the feedback prop", async () => {
    await act(async () => {
      root.render(
        createElement(
          OperatingSystemContextProvider,
          { platform: "mac" },
          createElement(
            ShortcutsProvider,
            null,
            createElement(DashboardAgentTurns, {
              messages: answer,
              activity: null,
              onIntent: () => {},
            })
          )
        )
      );
    });
    expect(button("Good answer")).toBeNull();
  });

  it("keeps the dialog with its contents when the details post fails", async () => {
    responses = [true, false];
    await mount(answer);
    await click(button("Bad answer"));
    await click(buttonByText("Other"));
    await typeComment("still here");
    await click(buttonByText("Submit feedback"));
    expect(posts).toHaveLength(2);
    expect(dialog()).not.toBeNull();
    expect(buttonByText("Other")?.getAttribute("aria-pressed")).toBe("true");
    expect(document.querySelector("textarea")?.value).toBe("still here");
  });

  it("reopens the dialog from the selected thumbs down without sending", async () => {
    await mount(answer);
    await click(button("Bad answer"));
    await click(buttonByText("Cancel"));
    await click(button("Bad answer"));
    expect(dialog()).not.toBeNull();
    expect(posts).toHaveLength(1);
  });

  it("has no thumbs on a series of only agent records", async () => {
    await mount([
      message("wake:1", "assistant", "woke"),
      message("investigate:1", "assistant", "x"),
    ]);
    expect(button("Good answer")).toBeNull();
  });

  it("moves focus into the dialog, and back to thumbs down after submit", async () => {
    await mount(answer);
    await click(button("Bad answer"));
    expect(dialog()?.contains(document.activeElement)).toBe(true);
    await click(buttonByText("Submit feedback"));
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(button("Bad answer"));
  });

  it("sends no success toast for failed requests or a superseded vote", async () => {
    let finish!: (ok: boolean) => void;
    responses = [false, new Promise<boolean>((resolve) => (finish = resolve)), true];
    await mount(answer);
    await click(button("Good answer"));
    expect(toasts).toEqual([{ variant: "error", message: "Couldn't send feedback" }]);
    toasts.length = 0;
    await click(button("Good answer"));
    await click(button("Bad answer"));
    await act(async () => finish(true));
    expect(toasts).toEqual([]);
  });

  it("submits once on mod+enter and keeps it from every other shortcut listener", async () => {
    const outside = vi.fn();
    const page = vi.fn();
    const portalRoot = vi.fn();
    const removed = vi.spyOn(window, "removeEventListener");
    document.addEventListener("keydown", page);
    document.body.addEventListener("keydown", portalRoot);
    await mount(
      answer,
      null,
      createElement(
        Button,
        {
          variant: "primary/medium",
          shortcut: { modifiers: ["mod"], key: "enter", enabledOnInputElements: true },
          onClick: outside,
        },
        "Run"
      )
    );
    await click(button("Bad answer"));
    page.mockClear();
    portalRoot.mockClear();
    const press = () =>
      act(async () => {
        document.querySelector("textarea")!.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter",
            code: "Enter",
            metaKey: true,
            bubbles: true,
            cancelable: true,
          })
        );
      });
    await press();
    expect(posts.filter((p) => p.kind === "details")).toHaveLength(1);
    expect(outside).not.toHaveBeenCalled();
    expect(page).not.toHaveBeenCalled();
    expect(portalRoot).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
    expect(removed).toHaveBeenCalledWith("keydown", expect.any(Function), true);
    document.removeEventListener("keydown", page);
    document.body.removeEventListener("keydown", portalRoot);
  });

  it("keeps the dialog open when Escape ends an IME composition", async () => {
    await mount(answer);
    await click(button("Bad answer"));
    await typeComment("日本");
    await act(async () => {
      document.querySelector("textarea")!.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          isComposing: true,
          bubbles: true,
          cancelable: true,
        })
      );
    });
    expect(dialog()).not.toBeNull();
    expect(document.querySelector("textarea")?.value).toBe("日本");
  });

  it.each(["investigate:1", "turn-error:1"])(
    "rates the answer, not a trailing %s record",
    async (recordId) => {
      await mount([message("a1", "assistant", "ANSWER"), message(recordId, "assistant", "x")]);
      await click(button("Good answer"));
      expect(posts[0]).toMatchObject({ messageId: "a1" });
    }
  );

  it("has no thumbs on a series of only a stored turn error", async () => {
    await mount([message("turn-error:1", "assistant", "failed")]);
    expect(button("Good answer")).toBeNull();
  });
});
