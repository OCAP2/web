import { GameEvent } from "./gameEvent";

const LOGIN_COMMAND = "#login";

/** Stands in for everything typed after #login, fixed so it does not reveal the password's length. */
export const LOGIN_MASK = "********";

/**
 * Masks the server admin password in an Arma #login chat command. The command,
 * matched in any case and ignoring surrounding whitespace, is kept, and
 * everything typed after it becomes {@link LOGIN_MASK}; any other message is
 * returned unchanged. The addon and the server mask new recordings the same
 * way; this covers recordings saved before they did.
 */
export function redactLoginCommand(message: string): string {
  const trimmed = message.trim();
  const command = trimmed.slice(0, LOGIN_COMMAND.length);
  if (command.toLowerCase() !== LOGIN_COMMAND) return message;
  return trimmed.slice(LOGIN_COMMAND.length).trim() === "" ? command : `${command} ${LOGIN_MASK}`;
}

/**
 * A chat message, typed by a player or sent by a script in a player's name
 * (an engine start-up mod writing "Engine starting..." to the vehicle channel).
 */
export class ChatEvent extends GameEvent {
  constructor(
    frameNum: number,
    id: number,
    readonly channel: string,
    readonly fromName: string,
    readonly message: string,
  ) {
    super(frameNum, "chat", id);
  }
}
