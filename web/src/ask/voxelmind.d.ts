export type Mark = { p?: number[]; r?: number; area?: number[] }
export type RouteResult = { tools: string[]; results: unknown[]; text: string }
export function makeVoxelMind(S: unknown, TOOLS: unknown): {
  PROMPT: () => string
  route: (q: string) => RouteResult
  collect: (res: unknown, ids: Set<string>, marks: Mark[]) => void
}
