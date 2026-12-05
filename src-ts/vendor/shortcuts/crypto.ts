/** Mirrors @deepseek-ai/dsh-util-crypto randomUUID. */
import { randomUUID as nodeRandomUUID } from 'node:crypto'

export function randomUUID(): string {
  return nodeRandomUUID()
}
