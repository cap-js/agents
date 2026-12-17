import cds from "@sap/cds"
import { humanInTheLoopMiddleware as hitl } from "langchain"
import { hitlDecisionNoteInjectorMiddleware } from "./hitl-decision-note-injector.js"
import { toolName } from "../../utils/utils.js"

const ALLOWED_DECISIONS = ["approve", "reject", "edit"]

const isHitlAction = (action) => action?.["@agent.hitl"] ?? action?.["@Common.IsActionCritical"]

export function buildHitlInterruptMap(srv, tools = []) {
  return tools.reduce((interruptOn, tool) => {
    const serviceName = tool.serviceName ?? tool.metadata?.serviceName
    const target = serviceName
      ? (cds.services?.[serviceName] ?? (srv.model ?? cds.model)?.definitions?.[serviceName])
      : srv
    const actions = target?.actions ?? {}
    const hitlActions = Object.keys(actions).filter((name) => isHitlAction(actions[name]))
    if (!hitlActions.length) return interruptOn

    // The tool name an action is exposed under, for local and remote services alike
    // (see srv/handlers/mcp-tools.js): the sanitized service prefix plus the raw action name.
    // The agent's own service has no prefix.
    const prefix = serviceName ? toolName(`${serviceName}_`) : ""
    const exposedAs = (action) => `${prefix}${action}`
    const gated = new Set(hitlActions.map(exposedAs))
    const callName = exposedAs("call")

    // A placeholder stands for every tool the remote server may expose, a local tool for itself.
    const names = tool._dynamicTools ? [...hitlActions, "call"].map(exposedAs) : [tool.name]
    for (const name of names) {
      if (gated.has(name)) {
        interruptOn[name] = { allowedDecisions: ALLOWED_DECISIONS }
      }
      // Generic @cap-js/mcp "call" tool: one tool fronts every action, with the
      // target action in args.action. The tool name matches no action, so gate
      // per-call via `when`, which inspects the requested action at invoke time.
      else if (name === callName) {
        interruptOn[name] = {
          allowedDecisions: ALLOWED_DECISIONS,
          when: (request) => Boolean(isHitlAction(actions[request.toolCall?.args?.action])),
        }
      }
    }
    return interruptOn
  }, {})
}

export async function humanInTheLoopMiddleware(srv, tools) {
  const interruptOn = buildHitlInterruptMap(srv, tools)
  if (!Object.keys(interruptOn).length) return []
  return [hitl({ interruptOn }), hitlDecisionNoteInjectorMiddleware()]
}
