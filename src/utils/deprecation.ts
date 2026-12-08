/**
 * Deprecation window for the connection-owning API (database, socket, cron,
 * cache and the name-based bridge/heartbeat). Those keep working until
 * katax-service-manager 1.0.0, which will not ship before this date.
 */
export const DEPRECATION_DEADLINE = '2027-03-08';

const MIGRATION_HINT =
  'Create the client in your app (katax-cli generates src/infra/*) and hand it to katax.register(). ' +
  'See CHANGELOG 0.7.0 "Migration".';

const warned = new Set<string>();

/**
 * Emits a Node DeprecationWarning once per code per process
 * (silenced with --no-deprecation like any other Node deprecation).
 */
export function deprecate(code: string, message: string): void {
  if (warned.has(code)) return;
  warned.add(code);
  process.emitWarning(
    `${message} Removed in katax-service-manager 1.0.0 (not before ${DEPRECATION_DEADLINE}). ${MIGRATION_HINT}`,
    { type: 'DeprecationWarning', code }
  );
}

/** Test helper: lets a deprecation fire again. */
export function resetDeprecationWarnings(): void {
  warned.clear();
}
