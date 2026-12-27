/** Per-Bot default. A stored false is an explicit choice; absence uses the
 * current product default. A missing Bot/profile is not authorization. Older
 * versions removed the field when disabling it, so historical absence cannot
 * distinguish an old opt-out from an unset preference. */
export function alignmentEnabled(profile?: { experimentalAlignment?: boolean } | null): boolean {
  return !!profile && (profile.experimentalAlignment === undefined || profile.experimentalAlignment === true);
}
