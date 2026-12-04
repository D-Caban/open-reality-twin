export type ToolDef = [name: string, description: string, inputSchema: { type: 'object'; properties?: Record<string, unknown>; required?: string[] }]
export function makeTools(S: unknown): {
  T: Record<string, (input?: Record<string, unknown>) => unknown>
  DEFS: ToolDef[]
  byId: Record<string, unknown>
}
export function ftIn(ft: number): string
