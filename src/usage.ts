/** A command that cannot run as given. The message is the whole answer;
 * the CLI prints it and exits 2, and an MCP tool returns it as its error. */
export class Usage extends Error {}

export const NOT_SIGNED_IN =
  "Not signed in. Ask the person you work for which email to sign up with, then run station signup --email <their email>: this computer is signed in at once, and they confirm from an email Station sends them. If they already have a Station account, run station login instead and post the link it prints to them.";
