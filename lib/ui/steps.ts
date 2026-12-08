// The checklist step shape (ported from ../adpilot-saas/components/ui/Steps.tsx, types
// only). Phase 3: moved into lib/ so the pure setup projection does not import a UI
// component; the Polaris checklist (Phase 5) imports these types from here.

export type StepStatus = "done" | "current" | "todo" | "blocked" | "skipped";

export interface StepItem {
  key: string;
  label: string;
  /** REQUIRED vs OPTIONAL is rendered, never implied by ordering. */
  requirement: "required" | "optional";
  status: StepStatus;
  detail?: string;
  href?: string;
}
