// Tests change process.env key by key: on Node 24.23 and later a replaced process.env object
// no longer reaches child processes started without an `env` option.

export function removeGitEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('GIT_')) delete process.env[key];
  }
}

export function restoreProcessEnv(saved: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(process.env)) {
    if (!(key in saved)) delete process.env[key];
  }
  Object.assign(process.env, saved);
}
