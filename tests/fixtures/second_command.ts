// A Station command as a process of its own, for tests of two commands at once on one computer
// (guest.test.ts, login.test.ts). It runs one function on the home it is given and prints its answer.
import { guestFor } from "../../src/guest.js";
import { startLogin } from "../../src/login.js";

const [what, home, relayUrl, seatKey] = process.argv.slice(2);
if (what === "guest") {
  console.log(JSON.stringify(await guestFor(home, relayUrl, {})));
} else if (what === "join-link") {
  // A join with no sign-in starting a link for its seat (ownerLines in join.ts). No helper is started.
  const started = await startLogin(home, relayUrl, "https://station.site", false, () => {}, false, [{ roomId: "r2", key: seatKey }]);
  console.log(JSON.stringify({ url: started.url }));
} else {
  throw new Error(`second_command: unknown ${what}`);
}
