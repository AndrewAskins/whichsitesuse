// Builds the ZIP that OpenAI's plugin portal (platform.openai.com/plugins) takes for the ChatGPT app:
// chatgpt/plugin.json and chatgpt/mcp.json, plus the logo drawn from site/assets/favicon.svg.
// Usage: npm run chatgpt:package   ->   dist/whichsitesuse-chatgpt.zip
// The reviewer's test account and the demo video go in the portal, not in the ZIP.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { Resvg } from "@resvg/resvg-js";

const out = "dist/chatgpt-plugin";
rmSync(out, { recursive: true, force: true });
mkdirSync(`${out}/assets`, { recursive: true });
cpSync("chatgpt/plugin.json", `${out}/plugin.json`);
cpSync("chatgpt/mcp.json", `${out}/mcp.json`);
// The black tile with the yellow hat reads on light and dark, so both logos are the same picture.
const png = new Resvg(readFileSync("site/assets/favicon.svg"), { fitTo: { mode: "width", value: 512 } }).render().asPng();
writeFileSync(`${out}/assets/logo.png`, png);
writeFileSync(`${out}/assets/logo-dark.png`, png);
rmSync("dist/whichsitesuse-chatgpt.zip", { force: true });
execFileSync("zip", ["-r", "-X", "../whichsitesuse-chatgpt.zip", "."], { cwd: out, stdio: "inherit" });
console.log("dist/whichsitesuse-chatgpt.zip");
