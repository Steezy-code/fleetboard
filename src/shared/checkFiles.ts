// The files that decide what a test, check or build command runs. One list, for the two places that
// ask: the fingerprint a team rule is bound to (main/teamrules.ts), which reads them in a folder, and
// the Ready card's flags (mergeReview.ts), which look for them in a diff.

/** Files at a project's top level that decide what a test, check or build command runs. */
export const DEFINES = [
  'package.json',
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  'bunfig.toml',
  'deno.json',
  'deno.jsonc',
  'Makefile',
  'makefile',
  'GNUmakefile',
  'justfile',
  'Justfile',
  'Taskfile.yml',
  'Taskfile.yaml',
  'pyproject.toml',
  'setup.cfg',
  'setup.py',
  'tox.ini',
  'noxfile.py',
  'pytest.ini',
  'conftest.py',
  'Cargo.toml',
  '.cargo/config.toml',
  'go.mod',
  'build.gradle',
  'build.gradle.kts',
  'pom.xml',
  'tsconfig.json'
]
/** and the runners' own config files, whatever their extension */
export const RUNNER_CONFIG = /^(vitest|vite|jest|playwright|webpack|rollup|babel|karma|mocha|ava|cypress|eslint|tsup|turbo|nx)\.config\.[cm]?[jt]s$|^\.mocharc(\.[a-z]+)?$|^\.babelrc(\.[a-z]+)?$|^\.eslintrc(\.[a-z]+)?$|^vitest\.workspace\.([cm]?[jt]s|json)$|^(turbo|nx|lerna)\.json$/

/** Not in the fingerprint: checks that are only looked for in a diff, hooks, and scripts whose name says what they do. */
const ALSO = /(^|\/)(\.(husky|githooks)\/[^/]+|\.?lefthook\.ya?ml|\.pre-commit-config\.yaml|biome\.jsonc?|\.?ruff\.toml|\.?mypy\.ini|tsconfig\.[^/]+\.json|scripts\/(tests?|checks?|lint)([-_.:][^/]*)?)$/

/**
 * Does this file (forward slashes, from the repo root) define what a check runs? At any depth, since a
 * workspace package has its own. Any `*.config.*` counts here, wider than the fingerprint: naming a
 * file to read costs less than asking the user again. All but `go.mod`: it says what is pulled in, which each new
 * dependency changes, and no check.
 */
export const definesCheck = (file: string): boolean => {
  const name = file.slice(file.lastIndexOf('/') + 1)
  return (name !== 'go.mod' && DEFINES.some((d) => file === d || file.endsWith(`/${d}`))) || RUNNER_CONFIG.test(name) || /.\.config\.[^.]+$/.test(name) || ALSO.test(file)
}
