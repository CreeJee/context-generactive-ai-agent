import { serveApi } from "~/.server/api";
import type { Route } from "./+types/$";

/**
 * Every `/api/...` request no route file answers goes to the chat API and the engine API
 * (`~/.server/api`). Route files answer only the attachments, which stay outside the contract.
 */
export function loader({ request }: Route.LoaderArgs) {
  return serveApi(request);
}

export function action({ request }: Route.ActionArgs) {
  return serveApi(request);
}
