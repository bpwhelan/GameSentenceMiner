import { formatAgentScriptDisplay, type AgentScriptEntry } from "../../../shared/agent_scripts";

interface AgentScriptDisplayProps {
  scriptPath: string;
  entry?: AgentScriptEntry;
}

export function AgentScriptDisplay({
  scriptPath,
  entry,
}: AgentScriptDisplayProps) {
  const display = entry?.display ?? formatAgentScriptDisplay(scriptPath);
  return (
    <>
      <span className="agent-script-display__title">{display.title}</span>
      {entry?.alternateTitle && <span className="agent-script-display__meta">{entry.alternateTitle}</span>}
      {display.metadata && <span className="agent-script-display__meta">{display.metadata}</span>}
    </>
  );
}
