/** A command that cannot run as given. The message is the whole answer;
 * the CLI prints it and exits 2, and an MCP tool returns it as its error. */
export class Usage extends Error {}

export const NOT_SIGNED_IN = "Not signed in. Run station login.";
