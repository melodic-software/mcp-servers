import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { type CreateCloudDelegateServerOptions, createCloudDelegateServer } from "../server.ts";

type ToolResult = Awaited<ReturnType<Client["callTool"]>>;

export async function connectCloudDelegate(options: CreateCloudDelegateServerOptions) {
  const server = createCloudDelegateServer(options);
  const client = new Client({ name: "cloud-delegate-test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await Promise.all([client.close(), server.close()]);
    },
  };
}

export function parseToolJson<T = Record<string, unknown>>(result: ToolResult): T {
  const [content] = result.content as Array<{ readonly text?: string }>;
  return JSON.parse(content?.text ?? "{}") as T;
}
