import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// A writable standard profile with a synthetic file login.
export function scoutFixture(home) {
  mkdirSync(home,{recursive:true,mode:0o700});
  home = realpathSync(home);
  for (const [file,data] of Object.entries({"config.toml":"","hooks.json":"{}","auth.json":"{}"})) {
    writeFileSync(join(home,file),data,{mode:0o600});
  }
  return { CODEX_HOME:home };
}
