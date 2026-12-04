/** The page's tabs, and which one a URL hash names. */
export const TABS = [
  { id: "run", label: "Run the integration" },
  { id: "reports", label: "Reports" },
  { id: "integrate", label: "Integrate" },
  { id: "checklist", label: "What a consumer does" },
] as const;
export type TabId = (typeof TABS)[number]["id"];

/** The tab `hash` names, or null when it names none (a snapshot anchor, an empty hash). */
export function tabFromHash(hash: string): TabId | null {
  const id = hash.replace(/^#/, "");
  return TABS.find((t) => t.id === id)?.id ?? null;
}
