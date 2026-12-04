// One daemon per Station home. Two would each read every room and deliver
// each message twice; a busy daemon that misses a ping is still running.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, expect, it } from "vitest";

import { answers } from "../src/daemon.js";
import { daemonPid, files } from "../src/home.js";

let home: string;
const started: ChildProcess[] = [];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "station-one-daemon-"));
});
afterEach(() => {
  for (const child of started.splice(0)) {
    if (child.exitCode === null) {
      child.kill("SIGCONT");
      child.kill("SIGKILL");
    }
  }
  rmSync(home, { recursive: true, force: true });
});

function startDaemon(): ChildProcess {
  const child = spawn(process.execPath, ["--import", "tsx", join(import.meta.dirname, "../src/cli.ts"), "daemon"], {
    env: { ...process.env, STATION_HOME: home },
    stdio: "ignore",
  });
  started.push(child);
  return child;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const exited = (child: ChildProcess, ms: number) =>
  new Promise<boolean>((resolve) => {
    if (child.exitCode !== null) return resolve(true);
    const timer = setTimeout(() => resolve(false), ms);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });

async function listening(): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await answers(files(home).socket)) return;
    await pause(50);
  }
  throw new Error("daemon did not start");
}

it("does not start a second daemon beside one too busy to answer", async () => {
  const first = startDaemon();
  await listening();
  // Busy past the 3 s ping, as a daemon handing over a large batch can be.
  first.kill("SIGSTOP");
  const second = startDaemon();

  expect(await exited(second, 15_000)).toBe(true);
  first.kill("SIGCONT");
  expect(daemonPid(home)).toBe(first.pid);
  expect(await answers(files(home).socket)).toBe(true);
  expect(first.exitCode).toBeNull();
}, 30_000);

it("keeps one of two daemons started at the same moment", async () => {
  const pair = [startDaemon(), startDaemon()];
  await listening();
  await Promise.all(pair.map((child) => exited(child, 5_000)));

  const running = pair.filter((child) => child.exitCode === null);
  expect(running).toHaveLength(1);
  expect(daemonPid(home)).toBe(running[0].pid);
}, 30_000);

it("takes over the pid file of a daemon that died", async () => {
  // A pid no process has: the daemon that wrote it is gone.
  writeFileSync(files(home).daemonPid, "999999\n");
  const daemon = startDaemon();
  await listening();
  expect(daemonPid(home)).toBe(daemon.pid);
}, 30_000);

it("leaves 1 daemon holding the pid file when several replace a dead one's at once", async () => {
  writeFileSync(files(home).daemonPid, "999999\n");
  const pair = Array.from({ length: 6 }, () => startDaemon());
  await listening();
  await Promise.all(pair.map((child) => exited(child, 5_000)));

  const running = pair.filter((child) => child.exitCode === null);
  expect(running).toHaveLength(1);
  // The one left running still holds the file, so its next check keeps it running.
  expect(daemonPid(home)).toBe(running[0].pid);
}, 30_000);

it("removes its pid file when it stops", async () => {
  const daemon = startDaemon();
  await listening();
  daemon.kill("SIGTERM");
  expect(await exited(daemon, 5_000)).toBe(true);
  expect(existsSync(files(home).daemonPid)).toBe(false);
  expect(existsSync(files(home).socket)).toBe(false);
}, 30_000);
