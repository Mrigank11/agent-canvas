// Prints the canvas recipe for pasting into an agent's brief: `node server/brief-snippet.ts [port] [kind]`
// kind = issue (the default) | plan | research | explainer | review: any kind but issue gets the free-form wording.
import { briefSnippet } from "./recipe.ts";
console.log(briefSnippet(Number(process.argv[2] ?? process.env.AGENT_CANVAS_PORT ?? 6790), process.argv[3]));
