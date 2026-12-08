/**
 * Imports an optional peer dependency (dotenv, mysql2, mongodb, redis).
 *
 * The specifier goes through a variable so TypeScript doesn't resolve it:
 * the build compiles the same whether or not the peer (and its types) is
 * installed. A literal import with `@ts-expect-error` broke as soon as the
 * peer was present (pnpm installs optional peers), and type-checked the call
 * sites against whatever version happened to be installed.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function importOptional(specifier: string): Promise<any> {
  return import(specifier);
}
