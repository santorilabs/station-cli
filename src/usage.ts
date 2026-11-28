/** A command that cannot run as given. The message is the whole answer;
 * the CLI prints it and exits 2, and an MCP tool returns it as its error. */
export class Usage extends Error {}

export const NOT_SIGNED_IN =
  "Not signed in. Ask your person which email to use, then run station signup --email <their email>. A new address signs this computer in at once, and they confirm using Station's email. An address with an account gets a link to give them.";
