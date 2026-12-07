/**
 * The bounds on a `submit_feedback` report. Shared so the tool's schema and the route that
 * records it can't drift apart and turn a valid report into a 400.
 */
export const DASHBOARD_AGENT_FEEDBACK_LIMITS = {
  message: 4000,
  toolName: 100,
} as const;

export const DASHBOARD_AGENT_ANSWER_RATINGS = ["up", "down"] as const;
export type DashboardAgentAnswerRating = (typeof DASHBOARD_AGENT_ANSWER_RATINGS)[number];

export const DASHBOARD_AGENT_ANSWER_RATING_KINDS = ["rating", "details"] as const;
export type DashboardAgentAnswerRatingKind = (typeof DASHBOARD_AGENT_ANSWER_RATING_KINDS)[number];

export const DASHBOARD_AGENT_ANSWER_RATING_REASONS = [
  "incorrect_information",
  "didnt_follow_instructions",
  "couldnt_complete_task",
  "not_helpful",
  "other",
] as const;
export type DashboardAgentAnswerRatingReason =
  (typeof DASHBOARD_AGENT_ANSWER_RATING_REASONS)[number];

export const DASHBOARD_AGENT_ANSWER_RATING_LIMITS = {
  messageId: 128,
  comment: 4000,
  reasons: DASHBOARD_AGENT_ANSWER_RATING_REASONS.length,
} as const;
