/** What counts as asking for a dry run. The permission gate and the tools read it here, so they cannot disagree. */
export const isDryRun = (value: string | undefined): boolean => /^(true|1|yes|on)$/i.test((value ?? '').trim());
