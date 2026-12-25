/** Personal tutorial state only. It never alters Bot settings, credentials or tasks. */
export const ONBOARDING_STEPS = 4;
export const ONBOARDING_EXAMPLE = "帮我列出 3 条整理桌面的建议，只回答文字，不访问任何网站或文件。";
export type OnboardingState = { step: number; status: "active" | "paused" | "skipped" | "completed"; revision: number };
export type OnboardingAction = "next" | "back" | "pause" | "resume" | "skip" | "restart";
export function newOnboarding(): OnboardingState { return { step: 1, status: "active", revision: 1 }; }
export function transitionOnboarding(current: OnboardingState | null, action: OnboardingAction, revision: number): OnboardingState | null {
  if ((current?.revision ?? 0) !== revision) return current;
  if (action === "restart") return { ...newOnboarding(), revision: revision + 1 };
  if (!current) return null;
  const state = { ...current };
  if (action === "resume" && state.status === "paused") state.status = "active";
  else if (state.status === "active") {
    if (action === "pause") state.status = "paused";
    else if (action === "skip") state.status = "skipped";
    else if (action === "next" && state.step < ONBOARDING_STEPS) state.step++;
    else if (action === "next") state.status = "completed";
    else if (action === "back" && state.step > 1) state.step--;
    else return current;
  } else return current;
  state.revision++;
  return state;
}
