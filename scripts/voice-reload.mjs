// oxlint-disable t3code/no-global-process-runtime -- Standalone macOS launcher uses the real host and executable architecture.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";

if (NodeOS.platform() !== "darwin") throw new Error("T3 Voice reload requires macOS.");
const architecture = NodeOS.arch();
const id = "local.t3voice.desktop";
const app = NodePath.join(NodeOS.homedir(), "Applications", "T3 Voice.app");
const history = NodePath.join(NodeOS.homedir(), ".t3-voice/userdata/logs/renderer-history.ndjson");
const stage = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-voice-reload-"));
const bundle = NodePath.join(stage, architecture === "arm64" ? "mac-arm64" : "mac", "T3 Voice.app");
const backup = NodePath.join(stage, "previous.app.disabled");
delete process.env.ELECTRON_RUN_AS_NODE;

function run(file, ...args) {
  return NodeChildProcess.execFileSync(file, args, { encoding: "utf8" }).trim();
}

function check(path) {
  if (
    !NodeFS.lstatSync(path).isDirectory() ||
    run(
      "/usr/bin/plutil",
      "-extract",
      "CFBundleIdentifier",
      "raw",
      NodePath.join(path, "Contents/Info.plist"),
    ) !== id
  ) {
    throw new Error("Unexpected application at " + path);
  }
}

// Ask only the installed Voice instance to quit. Never force-quit on timeout.
function instance(quit = false) {
  return Number(
    run(
      "/usr/bin/osascript",
      "-l",
      "JavaScript",
      "-e",
      `
    ObjC.import("AppKit");
    const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier("${id}").js;
    const current = apps.find(a => a.bundleURL.path.js === ${JSON.stringify(app)});
    if (current && ${quit}) current.terminate;
    current ? current.processIdentifier : 0;
  `,
    ),
  );
}

async function waitFor(predicate, message) {
  const deadline = Date.now() + 30000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(message);
    await NodeTimersPromises.setTimeout(500);
  }
}

check(app);
console.log("Building T3 Voice while the installed app stays open…");
NodeChildProcess.execFileSync(
  process.execPath,
  [
    "scripts/build-desktop-artifact.ts",
    "--platform",
    "mac",
    "--arch",
    architecture,
    "--target",
    "dir",
    "--output-dir",
    stage,
  ],
  { stdio: "inherit" },
);
check(bundle);
// Keep a stable designated requirement across rebuilt app bundles. Fail before
// quitting if the dedicated local signing identity is unavailable.
run("/usr/bin/codesign", "--force", "--sign", "T3 Voice Development", "--timestamp=none", bundle);
run("/usr/bin/codesign", "--verify", "--deep", bundle);
NodeFS.accessSync(
  NodePath.join(bundle, "Contents/Resources/apple-speech/t3-apple-speech"),
  NodeFS.constants.X_OK,
);
NodeFS.accessSync(NodePath.join(bundle, "Contents/Resources/app.asar"), NodeFS.constants.R_OK);
if (NodeFS.lstatSync(app).dev !== NodeFS.lstatSync(bundle).dev)
  throw new Error("Build and installation must share a volume.");

if (process.argv.includes("--build-only")) {
  console.log("Verified T3 Voice at " + bundle);
  process.exit(0);
}

console.log("Verified the new app. Restarting T3 Voice…");
check(app);
const wasRunning = instance(true);
await waitFor(() => !instance(), "Quit cancelled or timed out. Installed app unchanged.");
const started = Date.now();
let installed = false;
try {
  NodeFS.renameSync(app, backup);
  NodeFS.renameSync(bundle, app);
  installed = true;
  run("/usr/bin/open", app);
  await waitFor(() => {
    const pid = instance();
    if (!pid || !NodeFS.existsSync(history)) return false;
    return NodeFS.readFileSync(history, "utf8")
      .trim()
      .split("\n")
      .slice(-100)
      .some((line) => {
        try {
          const event = JSON.parse(line);
          return (
            event.mainPid === pid &&
            event.timestampUnixMs >= started &&
            event.event === "dom-ready" &&
            event.surface === "main"
          );
        } catch {
          return false;
        }
      });
  }, "New T3 Voice window did not finish loading.");
} catch (error) {
  if (installed && instance(true))
    await waitFor(() => !instance(), "Quit T3 Voice before restoring " + backup);
  if (installed) NodeFS.renameSync(app, bundle);
  if (NodeFS.existsSync(backup)) NodeFS.renameSync(backup, app);
  if (wasRunning) run("/usr/bin/open", app);
  throw error;
}
console.log("T3 Voice window loaded. Previous app saved at " + backup);
