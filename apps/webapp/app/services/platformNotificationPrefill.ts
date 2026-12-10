import { z } from "zod";

// Prefill for the admin notifications create form, passed as `?prefill=<base64url JSON>`.
// Tools outside the webapp build these links; nothing is saved until an admin submits the form.

const MAX_PREFILL_LENGTH = 8_000;
const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;

const WEBAPP_TYPES = ["card", "changelog"] as const;
const CLI_TYPES = ["info", "warn", "error", "success"] as const;

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

const httpsUrl = z.string().refine(isHttpsUrl, { message: "URL must use https" });

const NotificationPrefillSchema = z
  .object({
    surface: z.enum(["WEBAPP", "CLI"]),
    payloadType: z.enum([...WEBAPP_TYPES, ...CLI_TYPES]),
    scope: z.enum(["GLOBAL", "USER", "ORGANIZATION", "PROJECT"]),
    adminLabel: z.string().max(200),
    title: z.string().max(500),
    description: z.string().max(5_000),
    image: httpsUrl,
    actionUrl: httpsUrl,
    dismissOnAction: z.boolean(),
    endsAt: z.string().datetime(),
    // Relative end, counted from when the link is opened. Use this for links that may sit unopened.
    endsInDays: z.number().int().min(1).max(90),
  })
  .partial()
  .strict()
  .refine((p) => !(p.endsAt && p.endsInDays), { message: "Use endsAt or endsInDays, not both" })
  .refine((p) => !p.surface || !p.payloadType || allowedTypes(p.surface).includes(p.payloadType), {
    message: "payloadType is not allowed for this surface",
  });

function allowedTypes(surface: "WEBAPP" | "CLI"): readonly string[] {
  return surface === "CLI" ? CLI_TYPES : WEBAPP_TYPES;
}

type RawPrefill = z.infer<typeof NotificationPrefillSchema>;

export type NotificationPrefill = Omit<RawPrefill, "endsAt" | "endsInDays"> & {
  startsAt?: Date;
  endsAt?: Date;
};

export type NotificationPrefillResult =
  | { status: "none" }
  | { status: "valid"; prefill: NotificationPrefill }
  | { status: "invalid" };

// The form works in whole minutes, so round up rather than end earlier than asked.
const ceilToMinute = (ms: number) => new Date(Math.ceil(ms / MINUTE_MS) * MINUTE_MS);

export function parseNotificationPrefill(
  raw: string | null | undefined,
  { now, appOrigins }: { now: Date; appOrigins: string[] }
): NotificationPrefillResult {
  if (!raw) return { status: "none" };
  if (raw.length > MAX_PREFILL_LENGTH) return { status: "invalid" };

  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    return { status: "invalid" };
  }

  const parsed = NotificationPrefillSchema.safeParse(json);
  if (!parsed.success) return { status: "invalid" };

  const { endsAt, endsInDays, ...rest } = parsed.data;
  // The preview loads the image with the admin's cookies, so it can't point back at this app.
  if (rest.image && appOrigins.includes(new URL(rest.image).origin)) return { status: "invalid" };

  // A relative end starts the notification now rather than at the form's default start a day out,
  // so the whole window is visible.
  const schedule = endsInDays
    ? {
        startsAt: ceilToMinute(now.getTime()),
        endsAt: ceilToMinute(now.getTime() + endsInDays * DAY_MS),
      }
    : endsAt
      ? { endsAt: ceilToMinute(Date.parse(endsAt)) }
      : {};
  return {
    status: "valid",
    prefill: {
      ...rest,
      // A link that names only a surface gets that surface's first type, like the manual switch.
      payloadType: rest.payloadType ?? (rest.surface ? allowedTypes(rest.surface)[0] : undefined),
      ...schedule,
    } as NotificationPrefill,
  };
}
