import { serveMcp } from "~/.server/mcp";
import type { Route } from "./+types/mcp";

/**
 * The engine's MCP endpoint (streamable HTTP) for other agents on this computer: Goals, their
 * boards and stored memory as tools (`~/.server/mcp`).
 */
export function loader({ request }: Route.LoaderArgs) {
  return serveMcp(request);
}

export function action({ request }: Route.ActionArgs) {
  return serveMcp(request);
}
