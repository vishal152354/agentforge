import { defineTool } from "@agentforge/sdk";
import { z } from "zod";

export default defineTool({
  description: "Get the current date and time, optionally in an IANA time zone.",
  input: z.object({ timeZone: z.string().optional().describe("e.g. Asia/Kolkata") }),
  execute: ({ timeZone }) => ({
    iso: new Date().toISOString(),
    local: new Date().toLocaleString("en-US", { timeZone: timeZone ?? "UTC" }),
    timeZone: timeZone ?? "UTC",
  }),
});
