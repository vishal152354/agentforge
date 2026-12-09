import { mkdir } from "node:fs/promises";
import { defineTool } from "@agentforge/sdk";
import { z } from "zod";

export default defineTool({
  description: "Save a short note to the local notes directory. Requires human approval.",
  input: z.object({ title: z.string().min(1).max(80), body: z.string().max(5000) }),
  needsApproval: true,
  execute: async ({ title, body }, ctx) => {
    await mkdir(".forge/notes", { recursive: true });
    const file = `.forge/notes/${title.replace(/[^a-z0-9-_]+/gi, "_")}.md`;
    await Bun.write(file, `# ${title}\n\n${body}\n`);
    ctx.log("wrote note", { file });
    return { saved: file };
  },
});
