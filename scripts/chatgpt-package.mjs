// Builds the ZIP that OpenAI's plugin portal (platform.openai.com/plugins) takes for the ChatGPT app:
// chatgpt/plugin.json and chatgpt/mcp.json, plus the app icon from site/assets/app-icon-512.png
// (the same file the MCP server and the site serve, kept under the portal's 10 KB limit).
// Usage: npm run chatgpt:package   ->   dist/whichsitesuse-chatgpt.zip
// The reviewer's test account and the demo video go in the portal, not in the ZIP.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, rmSync } from "node:fs";

const out = "dist/chatgpt-plugin";
rmSync(out, { recursive: true, force: true });
mkdirSync(`${out}/assets`, { recursive: true });
cpSync("chatgpt/plugin.json", `${out}/plugin.json`);
cpSync("chatgpt/mcp.json", `${out}/mcp.json`);
// The black tile with the yellow hat reads on light and dark, so both logos are the same picture.
cpSync("site/assets/app-icon-512.png", `${out}/assets/logo.png`);
cpSync("site/assets/app-icon-512.png", `${out}/assets/logo-dark.png`);
rmSync("dist/whichsitesuse-chatgpt.zip", { force: true });
execFileSync("zip", ["-r", "-X", "../whichsitesuse-chatgpt.zip", "."], { cwd: out, stdio: "inherit" });
console.log("dist/whichsitesuse-chatgpt.zip");
