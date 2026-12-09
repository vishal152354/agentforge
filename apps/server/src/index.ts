import { serve } from "./serve.ts";

if (import.meta.main) await serve();

export { createApp } from "./app.ts";
export { serve } from "./serve.ts";
