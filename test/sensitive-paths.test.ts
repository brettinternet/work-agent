import { describe, expect, test } from "bun:test";
import {
  claudeSensitiveReadPermissions,
  isSensitiveRelativePath,
  sensitiveSeatbeltRegex,
} from "../src/sensitive-paths.ts";

const sensitivePaths = [
  ".env",
  ".ENV",
  ".env.local",
  ".Env.Local",
  ".env.example",
  ".env.sample",
  ".env.template",
  "nested/.env.production",
  "nested/.ENV.PRODUCTION",
  "server.key",
  "Server.KEY",
  ".key",
  ".KEY",
  "certificates/client.pem",
  "certificates/Client.PEM",
  "identity.p12",
  "Identity.P12",
  "certificate.pfx",
  "Certificate.PFX",
  ".ssh/config",
  ".SSH/config",
  ".git/config",
  ".GIT/config",
  ".git/hooks/pre-commit",
  ".aws/credentials",
  ".AWS/Credentials",
  ".config/gcloud/application_default_credentials.json",
  ".config/GCloud/Application_Default_Credentials.JSON",
  ".docker/config.json",
  ".DOCKER/Config.json",
  ".work-agent/identities.yaml",
  ".Work-Agent/identities.yaml",
  ".work-agent/mcp.json",
  ".work-agent/other.json",
  ".netrc",
  ".NETRC",
  ".npmrc",
  ".NPMRC",
  ".pypirc",
  ".PYPIRC",
  "auth.json",
  "Auth.json",
  "AUTH.JSON",
  ".codex/config.toml",
  ".Codex/config.toml",
  ".claude/settings.json",
  ".Claude/settings.json",
  ".pi/agent/auth.json",
  ".PI/Agent/auth.json",
  "Library/Keychains/login.keychain-db",
  "library/keychains/login.keychain-db",
  "id_rsa",
  "ID_RSA",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "ID_ED25519",
  "gh/hosts.yml",
  "GH/Hosts.YML",
  ".config/gh/hosts.yml",
  ".config/gh/config.yml",
  ".Config/GH/config.yml",
  "service.env",
  "Service.ENV",
  "nested/service.env",
  ".git-credentials",
  ".GIT-CREDENTIALS",
  ".kube/config",
  "nested/.KUBE/Config",
  ".pgpass",
  ".PGPASS",
  ".my.cnf",
  ".MY.CNF",
  ".terraform.d/credentials.tfrc.json",
  "infra/.Terraform.D/plugins",
  "terraform.tfstate",
  "infra/Prod.TFSTATE",
  "AuthKey.p8",
  "keys/apple.P8",
  "truststore.jks",
  "certs/App.JKS",
  "release.keystore",
  "android/Upload.KEYSTORE",
];

const publicPaths = [
  ".environment",
  ".Environment",
  "src/environment.ts",
  ["server", "key", "test.ts"].join("."),
  ["Server", "KEY", "test.ts"].join("."),
  "id_ed25519.pub",
  "ID_ED25519.pub",
  ".env.d/settings.yaml",
  ".ENV.d/settings.yaml",
  "credentials.ts",
  ".gitignore",
  ".github/workflows/ci.yaml",
  "hosts.yml",
  "docs/service.env.md",
  "terraform.tfstate.example.ts",
];

function claudeDenies(path: string): boolean {
  return claudeSensitiveReadPermissions().some((permission) => {
    const glob = /^Read\((.*)\)$/.exec(permission)?.[1];
    return glob ? new Bun.Glob(glob).match(path) : false;
  });
}

describe("shared sensitive path rules", () => {
  test.each([...sensitivePaths, ...publicPaths])("all formatters agree for %s", (path) => {
    const expected = sensitivePaths.includes(path);
    const seatbeltDenies = new RegExp(sensitiveSeatbeltRegex("/workspace")).test(
      `/workspace/${path}`,
    );

    expect(isSensitiveRelativePath(path)).toBe(expected);
    expect(seatbeltDenies).toBe(expected);
    expect(claudeDenies(path)).toBe(expected);
  });
});
