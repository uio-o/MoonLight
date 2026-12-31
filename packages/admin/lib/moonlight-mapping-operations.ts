export const mappingOperations = {
	openai: ['chat', 'responses', 'images.generations', 'images.edits'],
	anthropic: ['messages'],
	gemini: ['models.generate'],
} as const;

export type MappingProtocol = keyof typeof mappingOperations;
export type MappingEndpoint = { protocol: MappingProtocol; operation: string };

export function isMappingProtocol(protocol: unknown): protocol is MappingProtocol {
	return typeof protocol === 'string' && Object.hasOwn(mappingOperations, protocol);
}
