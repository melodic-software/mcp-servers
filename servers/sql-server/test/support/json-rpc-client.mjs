import { PassThrough } from "node:stream";

export function rpcClient() {
  const input = new PassThrough();
  const output = new PassThrough();
  const text = { out: "" };
  const waiting = new Map();
  let buffer = "";
  output.on("data", (chunk) => {
    text.out += chunk;
    buffer += chunk;
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      const message = JSON.parse(buffer.slice(0, at));
      buffer = buffer.slice(at + 1);
      waiting.get(message.id)?.(message);
      waiting.delete(message.id);
    }
  });
  let id = 0;
  const send = (method, params) =>
    new Promise((resolve) => {
      id += 1;
      waiting.set(id, resolve);
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  const call = async (name, args = {}) =>
    (await send("tools/call", { name, arguments: args })).result;
  return { input, output, text, send, call };
}
