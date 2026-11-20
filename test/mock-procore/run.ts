/** Run the mock Procore on a fixed port for manual testing with `npm run dev` + MCP Inspector. */
import { startMockProcore } from "./server";

const port = Number(process.env.MOCK_PROCORE_PORT ?? 4010);
startMockProcore(port).then((m) => {
  console.log(`Mock Procore listening on ${m.url}`);
  console.log(`  PROCORE_LOGIN_BASE=${m.url}`);
  console.log(`  PROCORE_API_BASE=${m.url}`);
  console.log(`  PROCORE_CLIENT_ID=${m.clientId}`);
  console.log(`  PROCORE_CLIENT_SECRET=${m.clientSecret}`);
});
