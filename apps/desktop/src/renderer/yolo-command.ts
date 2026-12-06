export const yoloCommandUsage = "/yolo [on|off] [all]";
export const yoloMemoryCommandUsage = "/yolo-memory [on|off] [all]";

export interface YoloCommand {
  enabled: boolean;
  all: boolean;
}

function parseAutoApprovalCommand(
  input: string,
  command: string,
  usage: string,
): YoloCommand | undefined {
  const escaped = command.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  if (!new RegExp(`^${escaped}(?:\\s|$)`, "iu").test(input)) return undefined;

  switch (input) {
    case command:
    case `${command} on`:
      return { enabled: true, all: false };
    case `${command} off`:
      return { enabled: false, all: false };
    case `${command} on all`:
      return { enabled: true, all: true };
    case `${command} off all`:
      return { enabled: false, all: true };
    default:
      throw new Error(`Invalid ${command} command. Usage: ${usage}.`);
  }
}

export function parseYoloCommand(input: string): YoloCommand | undefined {
  return parseAutoApprovalCommand(input, "/yolo", yoloCommandUsage);
}

export function parseYoloMemoryCommand(input: string): YoloCommand | undefined {
  return parseAutoApprovalCommand(
    input,
    "/yolo-memory",
    yoloMemoryCommandUsage,
  );
}
