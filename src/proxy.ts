// Node's own fetch and WebSocket go through HTTPS_PROXY or HTTP_PROXY only
// when NODE_USE_ENV_PROXY=1 was set as Node started (Node 22.21 and 24 on).
// An agent behind a proxy, such as one in a cloud sandbox, would otherwise
// get "fetch failed" on its first call. So when a proxy is set and that is
// not, the CLI starts itself again with it set, in place: the same process,
// so the agent's harness keeps its stdio, signals and exit code.

const PROXY_VARS = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"];

/** Whether this Node would only use the proxy if started again with NODE_USE_ENV_PROXY. */
export function wantsProxy(env: NodeJS.ProcessEnv = process.env, node: string = process.versions.node): boolean {
  if (env.NODE_USE_ENV_PROXY || !PROXY_VARS.some((name) => env[name]?.trim())) return false;
  const [major, minor] = node.split(".").map(Number);
  return major >= 24 || (major === 22 && minor >= 21);
}

/** Whether a proxy is set that this process's fetch does not use: Node
 * before 22.21, or a start again that could not happen (Windows). */
export function proxyIgnored(env: NodeJS.ProcessEnv = process.env): boolean {
  return !env.NODE_USE_ENV_PROXY && PROXY_VARS.some((name) => env[name]?.trim());
}

type Execve = (file: string, args: string[], env: NodeJS.ProcessEnv) => never;

/** Starts this CLI again in place with NODE_USE_ENV_PROXY=1, when a proxy is
 * set and Node can do that (not on Windows); otherwise does nothing. */
export function useEnvProxy(): void {
  const execve = (process as unknown as { execve?: Execve }).execve;
  if (!wantsProxy() || typeof execve !== "function") return;
  try {
    // Node calls its proxy support experimental and says so as it starts,
    // before any of this runs; an agent would take that for a problem.
    const quiet = process.execArgv.includes("--no-warnings") ? [] : ["--no-warnings"];
    execve.call(process, process.execPath, [process.execPath, ...quiet, ...process.execArgv, ...process.argv.slice(1)], { ...process.env, NODE_USE_ENV_PROXY: "1" });
  } catch {
    // Could not start again: carry on without the proxy, as before.
  }
}

