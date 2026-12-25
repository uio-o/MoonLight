export type MoonlightModelAccessMode = 'all' | 'allowlist' | 'denylist';

export function isMoonlightModelAllowed(
	mode: MoonlightModelAccessMode,
	modelIds: readonly string[],
	modelId: string,
	groupAuthorized: boolean
): boolean {
	if (!groupAuthorized) return false;
	if (mode === 'allowlist') return modelIds.includes(modelId);
	if (mode === 'denylist') return !modelIds.includes(modelId);
	return mode === 'all';
}
