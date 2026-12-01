import { GameEvent } from "./gameEvent";

const LOGIN_COMMAND = "#login";

/**
 * Whitespace around a #login command: JavaScript's, which adds U+FEFF to
 * Unicode White_Space, and U+0085, which the server and the addon count too.
 */
const LEADING_SPACE = /^[\s\u0085]+/;
const TRAILING_SPACE = /[\s\u0085]+$/;
const ONLY_SPACE = /^[\s\u0085]*$/;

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
  const trimmed = message.replace(LEADING_SPACE, "").replace(TRAILING_SPACE, "");
  const command = trimmed.slice(0, LOGIN_COMMAND.length);
  if (command.toLowerCase() !== LOGIN_COMMAND) return message;
  return ONLY_SPACE.test(trimmed.slice(LOGIN_COMMAND.length)) ? command : `${command} ${LOGIN_MASK}`;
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
