import { diffEntryId, parseDiffEntryId } from './diff.js'
import { ToolInputError, type ToolDefinition, type WorkbenchApi, args, text } from './tools.js'

export function glimpseDevTools(api: WorkbenchApi): ToolDefinition[] {
	if (!api.acceptBaseline) return []
	return [
		{
			name: 'glimpse_accept_baseline',
			description:
				'Accepts a diff entry as the new visual and behavioural baseline on disk (available only in `glimpse dev`). Use an entry "id" from `glimpse_get_diff`.',
			inputSchema: {
				type: 'object',
				properties: {
					id: {
						type: 'string',
						description:
							'Canonical diff entry id ("<example>::<framework>::<environment>") from glimpse_get_diff.',
					},
				},
				required: ['id'],
				additionalProperties: false,
			},
			annotations: { readOnlyHint: false, consequentialHint: true },
			execute: async (input: unknown) => {
				const a = args(input, ['id'])
				const entryId = text(a['id'], 'id') ?? ''
				if (!parseDiffEntryId(entryId)) {
					throw new ToolInputError(
						`Invalid diff entry id "${entryId}" (expected "<example>::<framework>::<environment>")`,
					)
				}
				if (!api.acceptBaseline) {
					throw new Error('Accepting baselines is only available in `glimpse dev`')
				}
				const result = await api.acceptBaseline(entryId)
				return {
					accepted: {
						id: diffEntryId(result.accepted),
						example: result.accepted.example,
						framework: result.accepted.framework,
						environment: result.accepted.environment,
						status: result.accepted.status,
					},
					counts: result.counts,
				}
			},
		},
	]
}
