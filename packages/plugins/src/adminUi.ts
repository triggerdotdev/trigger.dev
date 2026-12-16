/**
 * Back-office UI a plugin describes and the host renders: panels on an organization's page, and
 * whole pages under the back office. The host checks that the user is an instance admin before it
 * renders any of it or passes an action on.
 */

/** A field the operator fills in before an action runs. */
export type AdminActionField = {
  name: string;
  label: string;
  kind: "text" | "textarea" | "select";
  /** The field must equal this value, typed by the operator as confirmation. */
  mustEqual?: string;
  required?: boolean;
  /** Prefilled value. For a select, the selected option. */
  defaultValue?: string;
  placeholder?: string;
  /** One line under the field. */
  hint?: string;
  /** Select only. */
  options?: { value: string; label: string }[];
  /** Consecutive fields with the same group are shown together under this heading. */
  group?: string;
};

export type AdminAction = {
  intent: string;
  label: string;
  variant: "primary" | "secondary" | "tertiary" | "danger";
  /** Shown above the fields as a warning before the operator confirms. Use for what can't be undone. */
  warning?: string;
  /** Shown above the fields as plain text: what the action does, when it isn't a warning. */
  description?: string;
  fields: AdminActionField[];
  /** Sent with the action as fields the operator doesn't see, such as the id of a row. */
  values?: Record<string, string>;
  /**
   * With no fields and no warning the action runs on click, without a dialog. Set this to ask in a
   * dialog anyway.
   */
  confirm?: boolean;
  /** Open the action's dialog when the page loads, as when a link asks for it. */
  open?: boolean;
};

/** Where a link goes. The host builds the URL, so a plugin can only link inside the back office. */
export type AdminLink =
  | { page: string; query?: Record<string, string> }
  | { organizationId: string };

export type AdminTone = "default" | "dimmed" | "success" | "warning" | "error";

/** A value in a table cell or property. A string is plain text. */
export type AdminValue =
  | string
  | {
      text: string;
      link?: AdminLink;
      /** An outside https URL, such as an incident page, opened in a new tab. Other schemes are ignored. */
      url?: string;
      tone?: AdminTone;
      /** Show as code (keys, ids, JSON). */
      code?: boolean;
      /** Show as a small badge. */
      badge?: boolean;
      /** More text on hover. */
      tooltip?: string;
      /** A second, dimmed line under the text, such as a person's email under their name. */
      secondary?: string;
      /**
       * A point in time the host formats in the viewer's time zone, with the exact time on hover.
       * "relative" shows "3 hours ago"; "datetime" the date and time. `text` is the fallback.
       */
      date?: { at: string; style: "relative" | "datetime" };
    };

export type AdminTable = {
  columns: {
    key: string;
    label: string;
    align?: "left" | "right";
    /** Long text in this column wraps instead of widening the table. */
    wrap?: boolean;
  }[];
  rows: {
    id: string;
    cells: Record<string, AdminValue>;
    /** Shown at the end of the row. */
    actions?: AdminAction[];
  }[];
  /** Shown when there are no rows. */
  emptyText: string;
  /** Page controls under the table. The page number is the page URL's `page` query value. */
  pagination?: { page: number; totalPages: number };
};

/** A section of a back-office page, or one a plugin adds to an organization's page. */
export type AdminPanel = {
  title: string;
  /** Shown under the title. Use for facts about what the section shows. */
  description?: string;
  /** How the section works, shown behind an info icon next to the title. */
  info?: string;
  /** Shown at the top of the section. */
  notice?: { tone: "info" | "warning"; text: string };
  /** Read-only facts shown in the section. */
  properties: { label: string; value: AdminValue }[];
  table?: AdminTable;
  actions: AdminAction[];
};

/** A whole back-office page. */
export type AdminPage = {
  title: string;
  description?: string;
  /** How the page works, shown behind an info icon next to the title. */
  info?: string;
  /** Pages above this one, outermost first. */
  breadcrumbs?: { label: string; link: AdminLink }[];
  actions?: AdminAction[];
  /** A banner above the panels, for a state that affects the whole page, with its actions. */
  notice?: { tone: "info" | "warning"; text: string; actions?: AdminAction[] };
  panels: AdminPanel[];
};

export type AdminPageListing = {
  /** Lowercase letters, digits and dashes: the page's URL segment. */
  path: string;
  title: string;
  /** Listed on the back-office index. Detail pages reached by a link leave this off. */
  listed?: boolean;
};

export type AdminPageRequest = {
  path: string;
  /** The page URL's query string. */
  query: Record<string, string>;
  /** The host has verified this user is an instance admin. */
  adminUserId: string;
};

export type AdminPageActionInput = {
  /** The host has verified this user is an instance admin. */
  adminUserId: string;
  intent: string;
  fields: Record<string, string>;
  /** Set when the action came from the plugin's panel on this organization's page. */
  organizationId?: string;
};

/** What an action changed, for the host's admin audit record. Ids and names only, no secrets. */
export type AdminPageActionAudit = Record<string, string | string[] | null>;

export type AdminPageActionResult =
  | {
      ok: true;
      message?: string;
      data?: Record<string, unknown>;
      redirectTo?: AdminLink;
      /** Recorded with the request in the admin audit, as `body_summary.result`. */
      audit?: AdminPageActionAudit;
    }
  | { ok: false; errors: Record<string, string[] | undefined> };

/** A plugin that adds pages to the back office, and panels to the organization page. */
export interface AdminPagesProvider {
  adminPages(): AdminPageListing[];
  /** Null when there is no such page, or nothing at that query. The host answers 404. */
  adminPage(request: AdminPageRequest): Promise<AdminPage | null>;
  /** Sections for this organization's back-office page. */
  organizationAdminPanels(organizationId: string): Promise<AdminPanel[]>;
  handleAdminAction(input: AdminPageActionInput): Promise<AdminPageActionResult>;
}
