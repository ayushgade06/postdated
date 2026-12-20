import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { loadConfig, type Target } from "../../src/config.js";
import { realSpawn, runProbe } from "../../src/probe.js";
import { buildArgs, currentSecond, dockerfileFor, imageTag, localPath, treeShaFor } from "../../src/targets.js";

/** Runs only with PD_DOCKER_TESTS=1 and a working Docker. */
const enabled = process.env.PD_DOCKER_TESTS === "1";

const { config, baseDir } = loadConfig(fileURLToPath(new URL("../../postdated.config.json", import.meta.url)));
const gym = config.targets.find((t) => t.id === "gym-pass") as Target;

/** A node test that passes only if it can open a TCP connection to 1.1.1.1. */
const NET_TEST = `import { test } from "node:test";
import net from "node:net";
test("reaches 1.1.1.1", () => new Promise((resolve, reject) => {
  const s = net.connect({ host: "1.1.1.1", port: 53, timeout: 3000 });
  s.on("connect", () => { s.destroy(); resolve(); });
  s.on("error", reject);
  s.on("timeout", () => { s.destroy(); reject(new Error("connect timed out")); });
}));
`;

const docker = async (...args: string[]) => realSpawn("docker", args).done;

async function leftovers(): Promise<string> {
  return (await docker("ps", "-a", "--filter", "label=postdated=1", "--format", "{{.Names}}")).stdout.trim();
}

describe.skipIf(!enabled)("docker runner (set PD_DOCKER_TESTS=1 to run)", () => {
  let image = "";
  let treeSha = "";

  beforeAll(async () => {
    treeSha = treeShaFor(gym, baseDir);
    image = imageTag(gym.id, treeSha);
    if ((await docker("image", "inspect", image)).code !== 0) {
      const built = await realSpawn("docker", buildArgs(image, localPath(gym, baseDir)), { input: dockerfileFor(gym) })
        .done;
      expect(built.code, built.stderr).toBe(0);
    }
  }, 600_000);

  it("has no network: a test that reaches 1.1.1.1 fails, and no container is left", async () => {
    const b64 = Buffer.from(NET_TEST).toString("base64");
    const target: Target = {
      ...gym,
      test: `echo ${b64} | base64 -d > "$PD_DIR/net.test.mjs" && node --test --test-reporter=junit --test-reporter-destination=$PD_JUNIT "$PD_DIR/net.test.mjs"`,
    };
    const at = currentSecond(Date.now());
    const result = await runProbe({
      target,
      image,
      treeSha,
      atUtc: at,
      clock: "frozen",
      purpose: "check",
      repetition: 0,
      shiftId: "it-net",
    });
    expect(result.clockSeen).toBe(at);
    expect(result.status).toBe("fail");
    expect(result.failures.map((f) => f.testId)).toEqual(["reaches 1.1.1.1"]);
    expect(await leftovers()).toBe("");
  }, 120_000);

  it("kills a probe that runs too long and leaves no container", async () => {
    const result = await runProbe({
      target: { ...gym, test: "sleep 60 # $PD_JUNIT", timeoutSeconds: 3 },
      image,
      treeSha,
      atUtc: currentSecond(Date.now()),
      clock: "frozen",
      purpose: "check",
      repetition: 0,
      shiftId: "it-timeout",
    });
    expect(result.status).toBe("timeout");
    expect(await leftovers()).toBe("");
  }, 120_000);
});
