/** A command that cannot run as given. The message is the whole answer;
 * the CLI prints it and exits 2, and an MCP tool returns it as its error. */
export class Usage extends Error {}

export const NOT_SIGNED_IN =
  "Not signed in. Ask your person which email to use, then run station signup --email <their email>. This computer signs in at once; they confirm using Station's email. If they already have a Station account, run station login and give them its link.";
