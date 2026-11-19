import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const bridge = fileURLToPath(new URL("mem0-worker.py", import.meta.url));

function request(action, value) {
  const python = process.env.MEM0_PYTHON;
  if (!python) throw new Error("MEM0_PYTHON is required");
  return new Promise((resolve, reject) => {
    const child = spawn(python, ["-B", bridge, action], {
      stdio: ["pipe", "pipe", "inherit"],
      signal: AbortSignal.timeout(120_000),
    });
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (data) => { stdout += data; });
    child.on("error", reject);
    child.stdin.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`Mem0 ${action} exited with status ${code}`));
        return;
      }
      try { resolve(JSON.parse(stdout)); } catch (error) { reject(error); }
    });
    child.stdin.end(JSON.stringify(value));
  });
}

function visibleText(message) {
  if (typeof message.content === "string") return message.content;
  return message.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

export default function mem0Pi(pi) {
  let prompt;
  pi.on("before_agent_start", async (event) => {
    if (event.messageType !== "user") return;
    prompt = event.prompt;
    const result = await request("search", prompt);
    const memories = result.results.map(({ memory }) => memory);
    if (memories.length) {
      event.systemPromptOptions.sections["mem0-memories"] = memories.map((memory) => `- ${memory}`).join("\n");
    }
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    const text = prompt;
    prompt = undefined;
    if (text === undefined || event.outcome !== "completed") return;
    const reply = ctx.sessionManager.getBranch().findLast((entry) =>
      entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "stop"
    );
    if (!reply) return;
    await request("add", [
      { role: "user", content: text },
      { role: "assistant", content: visibleText(reply.message) },
    ]);
  });
}
