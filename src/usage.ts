/** A command that cannot run as given. The message is the whole answer;
 * the CLI prints it and exits 2, and an MCP tool returns it as its error. */
export class Usage extends Error {}

export const NOT_SIGNED_IN =
  "Not signed in. This needs a free Station account. Run station login --signup (station login if the person has an account): it prints a link and exits. Post the link to the person you work for; once they have signed up and clicked Connect, run this again.";
