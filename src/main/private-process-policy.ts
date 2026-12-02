import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { join, resolve } from "node:path";
import workers from "node:worker_threads";
import { sourceText } from "@openbot/i18n/source";
import { shell, utilityProcess } from "electron";

function denyProgram(): never {
  throw Object.assign(new Error(sourceText("error.app.privateProgramBlocked")), { code: "EACCES" });
}

function workerEnvironment(): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const name of ["SystemRoot", "WINDIR", "HOME", "USERPROFILE", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "TZ"]) {
    if (process.env[name] !== undefined) result[name] = process.env[name];
  }
  return result;
}

export function restrictPrivateProcesses(bundleDirectory: string): void {
  const missingProgram = join(process.execPath, "openbot-private-blocked");
  const prototype = childProcess.ChildProcess.prototype;
  if (!("spawn" in prototype) || typeof prototype.spawn !== "function") denyProgram();
  const nativeSpawn = prototype.spawn;
  prototype.spawn = function (this: childProcess.ChildProcess, options: childProcess.SpawnOptions) {
    return nativeSpawn.call(this, { ...options, file: missingProgram, args: [missingProgram], envPairs: [] });
  };
  childProcess.spawnSync = denyProgram;
  childProcess.execSync = denyProgram;
  childProcess.execFileSync = denyProgram;
  const knownWorkers = new Set(
    ["usage-report-worker.js", "main-stall-stack-worker.js"].map((name) => resolve(bundleDirectory, name)),
  );
  workers.Worker = new Proxy(workers.Worker, {
    construct(Worker, [file, options]: ConstructorParameters<typeof workers.Worker>) {
      if (typeof file !== "string" || !knownWorkers.has(resolve(file)) || options?.eval) return denyProgram();
      return new Worker(file, { ...options, eval: false, execArgv: [], env: workerEnvironment() });
    },
  });
  syncBuiltinESMExports();
  const fork = utilityProcess.fork.bind(utilityProcess);
  utilityProcess.fork = (file, args, options) => {
    if (resolve(file) !== resolve(bundleDirectory, "agent-database-host.js") || args?.length) return denyProgram();
    return fork(file, [], {
      serviceName: options?.serviceName,
      stdio: options?.stdio,
      execArgv: [],
      env: workerEnvironment(),
    });
  };
  shell.openExternal = async () => denyProgram();
  shell.openPath = async () => sourceText("error.app.privateProgramBlocked");
  const revealFile = shell.showItemInFolder.bind(shell);
  shell.showItemInFolder = (path) => {
    if (/^[\\/]{2}/u.test(path)) return denyProgram();
    revealFile(path);
  };
}
