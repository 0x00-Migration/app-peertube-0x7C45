// A fatal error before anything listens leaves a process nobody can reach (the window would load forever): exit, and
// the runtime restarts the backend (up to 4 a minute). Once something listens, errors are only logged.
export function shouldExitOnError(server: { listening: boolean } | undefined): boolean {
  return !server?.listening;
}
