import { sep } from "node:path";

export type SensitivePathRule =
  | { kind: "directory"; path: string }
  | { kind: "basename"; name: string }
  | { kind: "path-suffix"; path: string }
  | { kind: "basename-prefix"; prefix: string }
  | { kind: "extension"; extension: string };

/** Sensitive workspace paths. Every enforcement layer is derived from this table. */
export const SENSITIVE_PATH_RULES: readonly SensitivePathRule[] = [
  { kind: "directory", path: ".ssh" },
  { kind: "directory", path: ".git" },
  { kind: "directory", path: ".codex" },
  { kind: "directory", path: ".claude" },
  { kind: "directory", path: ".pi/agent" },
  { kind: "directory", path: ".config/gh" },
  { kind: "directory", path: ".terraform.d" },
  { kind: "directory", path: ".work-agent" },
  { kind: "directory", path: "Library/Keychains" },
  { kind: "basename", name: "auth.json" },
  { kind: "basename", name: "service.env" },
  { kind: "basename", name: ".git-credentials" },
  { kind: "basename", name: ".pgpass" },
  { kind: "basename", name: ".my.cnf" },
  { kind: "basename", name: ".netrc" },
  { kind: "basename", name: ".npmrc" },
  { kind: "basename", name: ".pypirc" },
  { kind: "basename", name: "id_rsa" },
  { kind: "basename", name: "id_dsa" },
  { kind: "basename", name: "id_ecdsa" },
  { kind: "basename", name: "id_ed25519" },
  { kind: "path-suffix", path: "gh/hosts.yml" },
  { kind: "path-suffix", path: ".kube/config" },
  { kind: "path-suffix", path: ".aws/credentials" },
  { kind: "path-suffix", path: "gcloud/application_default_credentials.json" },
  { kind: "path-suffix", path: ".docker/config.json" },
  { kind: "basename-prefix", prefix: ".env" },
  { kind: "extension", extension: ".key" },
  { kind: "extension", extension: ".pem" },
  { kind: "extension", extension: ".p12" },
  { kind: "extension", extension: ".pfx" },
  { kind: "extension", extension: ".tfstate" },
  { kind: "extension", extension: ".p8" },
  { kind: "extension", extension: ".jks" },
  { kind: "extension", extension: ".keystore" },
];

function normalizedParts(path: string): string[] {
  return path
    .split(sep)
    .flatMap((part) => part.split("/"))
    .filter(Boolean)
    .map((part) => part.toLowerCase());
}

/** Structured predicate used by the Pi workspace policy. */
export function isSensitiveRelativePath(path: string): boolean {
  const parts = normalizedParts(path);
  const name = parts.at(-1);
  if (!name) return false;
  const normalizedPath = parts.join("/");

  return SENSITIVE_PATH_RULES.some((rule) => {
    switch (rule.kind) {
      case "directory": {
        const directory = rule.path.toLowerCase();
        return (
          normalizedPath === directory ||
          normalizedPath.includes(`/${directory}/`) ||
          normalizedPath.endsWith(`/${directory}`) ||
          normalizedPath.startsWith(`${directory}/`)
        );
      }
      case "basename":
        return name === rule.name.toLowerCase();
      case "path-suffix": {
        const suffix = rule.path.toLowerCase();
        return normalizedPath === suffix || normalizedPath.endsWith(`/${suffix}`);
      }
      case "basename-prefix": {
        const prefix = rule.prefix.toLowerCase();
        return name === prefix || name.startsWith(`${prefix}.`);
      }
      case "extension":
        return name.endsWith(rule.extension.toLowerCase());
      default: {
        const exhaustive: never = rule;
        return exhaustive;
      }
    }
  });
}

function caseInsensitiveGlob(value: string): string {
  return [...value]
    .map((character) => {
      if (/[a-zA-Z]/.test(character)) {
        return `[${character.toLowerCase()}${character.toUpperCase()}]`;
      }
      return character;
    })
    .join("");
}

function rootAndNested(path: string): string[] {
  return [path, `**/${path}`];
}

/** Case-insensitive glob patterns matching every sensitive path rule. */
export function sensitivePathGlobs(searchRelativePath?: string): string[] {
  const globs = SENSITIVE_PATH_RULES.flatMap((rule): string[] => {
    switch (rule.kind) {
      case "directory": {
        const pattern = caseInsensitiveGlob(rule.path);
        return rootAndNested(pattern).flatMap((path) => [path, `${path}/**`]);
      }
      case "basename":
      case "path-suffix": {
        const pattern = caseInsensitiveGlob(rule.kind === "basename" ? rule.name : rule.path);
        return rootAndNested(pattern);
      }
      case "basename-prefix": {
        const pattern = caseInsensitiveGlob(rule.prefix);
        return rootAndNested(pattern).concat(rootAndNested(`${pattern}.*`));
      }
      case "extension": {
        const pattern = caseInsensitiveGlob(rule.extension);
        return [`*${pattern}`, `**/*${pattern}`];
      }
      default: {
        const exhaustive: never = rule;
        return exhaustive;
      }
    }
  });

  if (searchRelativePath) {
    const searchParts = normalizedParts(searchRelativePath);
    if (searchParts.length > 0) {
      for (const rule of SENSITIVE_PATH_RULES) {
        if (rule.kind !== "directory" && rule.kind !== "path-suffix") continue;
        const ruleParts = normalizedParts(rule.path);
        if (ruleParts.length < 2) continue;
        for (let prefixLen = 1; prefixLen < ruleParts.length; prefixLen++) {
          if (searchParts.length < prefixLen) continue;
          const tail = searchParts.slice(-prefixLen);
          if (tail.every((part, idx) => part === ruleParts[idx])) {
            const remaining = caseInsensitiveGlob(ruleParts.slice(prefixLen).join("/"));
            globs.push(`/${remaining}`);
            if (rule.kind === "directory") {
              globs.push(`/${remaining}/**`);
            }
          }
        }
      }
    }
  }

  return [...new Set(globs)];
}
