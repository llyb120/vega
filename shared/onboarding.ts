/** Account-scoped learning progress. No sample data or user input is persisted. */
export const CURRICULUM_VERSION = 2;
export const ONBOARDING_OFFER_MS = 15000;
export const LESSONS = [
  ["hello", "delegate", "parallel"],
  ["intent", "question", "follow-up", "coding", "polish"],
  ["conclusion", "citation", "versions", "artifacts"],
  ["direct", "browser", "handoff"],
  ["sharing", "tags", "memory"],
  ["principles", "vault", "models", "connections", "clients"],
  ["schedule", "initiative", "stop"],
] as const;
export const LESSON_IDS: readonly string[] = LESSONS.flat();
export const ONBOARDING_STEPS = LESSON_IDS.length;
export type OnboardingState = {
  step: number; lessonId: string; status: "active" | "paused" | "skipped" | "completed";
  revision: number; curriculumVersion: number; autoPresented: boolean;
  /** Only a reservation. The revision is its CAS identity, not proof of display. */
  offerUntil?: number;
  /** Proof of the exact claim revision consumed by a successful present CAS. */
  presentedOfferRevision?: number;
  /** The short introduction was finished, not the optional 26 exercises. */
  introCompleted?: true;
};
export const ACTIONS = ["claim", "present", "release", "next", "back", "go", "pause", "resume", "skip", "restart", "finish-intro"] as const;
export type OnboardingAction = typeof ACTIONS[number];
export function newOnboarding(): OnboardingState {
  return { step: 1, lessonId: LESSON_IDS[0], status: "active", revision: 1, curriculumVersion: CURRICULUM_VERSION, autoPresented: false };
}
// Old progressed/skipped/completed accounts never auto-open after an update. The
// ambiguous old untouched step 1 gets one offer, not one offer per device/build.
export function normalizeOnboarding(raw: Partial<OnboardingState>): OnboardingState {
  const { status, revision } = raw;
  if (!status || !["active","paused","skipped","completed"].includes(status) || !Number.isSafeInteger(revision) || revision! < 1) throw Error("Invalid tutorial state");
  const old = !raw.lessonId && raw.curriculumVersion == null;
  const id = old ? (["hello","delegate","conclusion","vault"][(raw.step ?? 1)-1] || "hello") : raw.lessonId;
  const index = LESSON_IDS.indexOf(id || "");
  const autoPresented = old ? !(status==="active" && raw.step===1 && revision===1) : raw.autoPresented !== false;
  return { step: index < 0 ? 1 : index+1, lessonId: LESSON_IDS[Math.max(0,index)], status, revision: revision!,
    curriculumVersion: CURRICULUM_VERSION, autoPresented,
    ...(status==="completed" && raw.introCompleted===true ? {introCompleted:true as const}:{}),
    ...(status==="active" && autoPresented && Number.isSafeInteger(raw.presentedOfferRevision) && raw.presentedOfferRevision!>0 && raw.presentedOfferRevision===revision!-1 ? {presentedOfferRevision:raw.presentedOfferRevision}:{}),
    ...(status==="active" && !autoPresented && Number.isSafeInteger(raw.offerUntil) && raw.offerUntil!>0 ? {offerUntil:raw.offerUntil} : {}) };
}
export function transitionOnboarding(current: OnboardingState | null, action: OnboardingAction, revision: number, lessonId?: string, now = Date.now()): OnboardingState | null {
  if ((current?.revision ?? 0) !== revision) return current;
  if (action === "restart") return { ...newOnboarding(), autoPresented: true, revision: revision+1 };
  if (!current) return null;
  const state = { ...current };
  // Claiming a seat, rendering the dialog, and recording that it was actually
  // presented are distinct. An abandoned reservation expires, and neither a
  // late acknowledgement nor a release can modify a replacement reservation.
  if (action === "claim") {
    if (state.status!=="active" || state.autoPresented || (state.offerUntil ?? 0)>now) return current;
    return {...state,offerUntil:now+ONBOARDING_OFFER_MS,revision:revision+1};
  }
  if (action === "present" || action === "release") {
    if (state.status!=="active" || state.autoPresented || !state.offerUntil || (action==="present" && state.offerUntil<=now)) return current;
    delete state.offerUntil;
    delete state.presentedOfferRevision;
    return {...state,autoPresented:action==="present",revision:revision+1,...(action==="present"?{presentedOfferRevision:revision}:{})};
  }
  if (action === "resume" && state.status === "paused") state.status = "active";
  else if (state.status === "active") {
    // An explicit learner action also proves they saw the lesson. If both
    // presentation ACK attempts failed, next/go/pause/skip can still save
    // progress under the exact revision instead of trapping them on lesson 1.
    if (action === "pause") state.status = "paused";
    else if (action === "skip") state.status = "skipped";
    else if (action === "finish-intro") {state.status="completed";state.introCompleted=true;}
    else if (action === "next" && state.step < ONBOARDING_STEPS) state.step++;
    else if (action === "next") state.status = "completed";
    else if (action === "back" && state.step > 1) state.step--;
    else if (action === "go" && LESSON_IDS.includes(lessonId || "") && lessonId !== current.lessonId) state.step = LESSON_IDS.indexOf(lessonId!)+1;
    else return current;
  } else return current;
  delete state.offerUntil; delete state.presentedOfferRevision;
  state.autoPresented = true; state.lessonId = LESSON_IDS[state.step-1]; state.revision++;
  return state;
}
