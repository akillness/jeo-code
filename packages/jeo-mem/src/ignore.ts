export const IGNORE_DIRS: ReadonlySet<string> = new Set([
  "node_modules",
  "dist",
  ".git",
  ".jeo",
  ".jeopi",
  ".mex",
  ".zvec-grep",
  ".venv",
  "coverage",
  "build",
  "builds",
  "temp",
  "obj",
  "logs",
  "graphify-out",
  "llm-wiki",
  "library",
  "gen",
  "target",
  "__pycache__",
]);

export function isIgnoredDir(name: string): boolean {
  if (!name || name === "." || name === "..") return false;
  if (name.startsWith(".")) return true;
  return IGNORE_DIRS.has(name.toLowerCase());
}
