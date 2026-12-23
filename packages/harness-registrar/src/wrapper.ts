import { RegistrarError, type ServerTransport } from "./descriptor.ts";

/**
 * Prepends an arbitrary caller-supplied command wrapper onto a stdio transport without assuming
 * any specific wrapper binary or secret-injection tool.
 */
export function composeWrapper(
  transport: ServerTransport,
  wrapper?: readonly string[],
): ServerTransport {
  if (wrapper === undefined || wrapper.length === 0) {
    return transport;
  }
  const tokens = wrapper.map((token) => token.trim()).filter((token) => token.length > 0);
  if (tokens.length === 0) {
    return transport;
  }
  if (transport.kind !== "stdio") {
    throw new RegistrarError(
      "WRAPPER_UNSUPPORTED_FOR_HTTP",
      `Cannot apply --wrapper to HTTP transport (${transport.url}); command wrappers only apply to stdio servers.`,
    );
  }
  const [wrapperCommand, ...wrapperArgs] = tokens;
  if (wrapperCommand === undefined) {
    return transport;
  }
  return {
    kind: "stdio",
    command: wrapperCommand,
    args: [...wrapperArgs, transport.command, ...transport.args],
    ...(transport.env === undefined ? {} : { env: transport.env }),
  };
}
