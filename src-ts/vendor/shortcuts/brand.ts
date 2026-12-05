/** Minimal vendored brand type, mirrors @deepseek-ai/dsh-brand. */
export type Branded<T extends string> = string & { readonly __brand: T }
