/** The Node major the repository is built, tested and released on (CI uses 24). */
export const SUPPORTED_NODE_MAJOR = 24;

/** Returns a one-line warning when `version` is not the supported Node major, else null. */
export function nodeVersionWarning(version = process.version, supported = SUPPORTED_NODE_MAJOR) {
  const major = Number(/^v?(\d+)\./.exec(version)?.[1]);
  if (major === supported) return null;
  return `Wrong Node version: running ${version}, but release and QA evidence requires Node ${supported}.x (see docs/testing/TEST_STRATEGY.md section 4.7). Switch with nvm/fnm or put Node ${supported} first on PATH; results from other majors are not release evidence.`;
}
