// Runs before every test file. The switches are remembered in a folder of the tests' own, never
// in this computer's cache folder.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const folder = mkdtempSync(join(tmpdir(), "mindthedragons-test-"));
process.env.LOCALAPPDATA = folder;
process.env.XDG_CACHE_HOME = folder;
process.env.HOME = folder;
