import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

export async function connectTools(register: (server: McpServer) => void) {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  register(server);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return {
    client,
    close: async () => {
      await Promise.all([client.close(), server.close()]);
    },
  };
}

export function parseTextContent<T>(result: Awaited<ReturnType<Client["callTool"]>>): T {
  const [content] = result.content as Array<{ text: string }>;
  return JSON.parse(content?.text ?? "{}") as T;
}
