// A stand-in for tirion.exe, run by the real Omega supervisor in tests.
// argv: <mode> <the night flags Postdated passes to Tirion>
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const [mode, ...args] = process.argv.slice(2);
const value = (flag) => args[args.indexOf(flag) + 1];
const cd = value("--cd");
const resultFile = value("--result-file");
const deny = args.flatMap((a, i) => (a === "--deny-tool" ? [args[i + 1]] : []));

let brief = "";
for await (const chunk of process.stdin) brief += chunk;
writeFileSync(join(dirname(resultFile), "last-brief.txt"), brief);

const result = (over = {}) =>
  writeFileSync(
    resultFile,
    JSON.stringify({
      schema_version: 1,
      session_id: "sess_standin",
      final_text: "Done. The test now derives its date from the clock.",
      effective_restrictions: { deny_patterns: deny, unmatched_deny: [] },
      ...over,
    }),
  );
const edit = () => {
  const file = join(cd, "test", "pass.test.js");
  writeFileSync(file, readFileSync(file, "utf8").replace("2027-03-14", "new Date()"));
};

switch (mode) {
  case "edit":
    edit();
    result();
    break;
  case "product":
    edit();
    writeFileSync(join(cd, "src", "clock.js"), "export const now = () => new Date();\n");
    result();
    break;
  case "nochange":
    result();
    break;
  case "sleep":
    await new Promise((done) => setTimeout(done, 60_000));
    break;
  case "exit75": {
    const counter = join(dirname(resultFile), "count");
    if (!existsSync(counter)) {
      writeFileSync(counter, "1");
      process.exit(75);
    }
    edit();
    result();
    break;
  }
  case "limit":
    result({
      exit_classification: "failure",
      error: "usage limit reached for the plan; resets at 2030-01-01T00:00:00Z",
    });
    process.exit(1);
    break;
  case "limit-no-reset":
    result({ exit_classification: "failure", error: "rate limit reached" });
    process.exit(1);
    break;
  case "fail":
    process.stderr.write("something broke\n");
    process.exit(3);
    break;
  case "exit143":
    result();
    process.exit(143);
    break;
  case "unmatched":
    edit();
    result({ effective_restrictions: { deny_patterns: [...deny, "Bash"], unmatched_deny: ["Bash"] } });
    break;
  case "env":
    process.stdout.write(JSON.stringify(process.env));
    result();
    break;
  case "mcp-down":
    // The first run gets SonarQube's MCP server and fails because it does not start; the retry has none.
    if (args.includes("--mcp-config")) {
      process.stdout.write(JSON.stringify({ token: process.env.SONAR_TOKEN === undefined ? "absent" : "present" }));
      result({ exit_classification: "failure", error: 'mcp server "sonarqube" did not start' });
      process.exit(1);
    }
    edit();
    result();
    break;
  default:
    process.exit(2);
}
