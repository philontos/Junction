import { createAgentSessions } from "./agent-session.js";
import { localRunner } from "../fleet/runner.js";

// Only the owner-local HTTP/WebSocket runtime imports this singleton.
export const ownedAgentSession = createAgentSessions(localRunner);
