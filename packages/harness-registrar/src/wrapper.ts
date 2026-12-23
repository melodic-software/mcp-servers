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
  const [wrapperCommand, ...wrapperArgs] = wrapper;
  if (wrapperCommand === undefined || wrapperCommand.trim() === "") {
    throw new RegistrarError(
      "INVALID_OPTIONS",
      "Command wrapper must begin with a non-empty executable name.",
    );
  }
  if (transport.kind !== "stdio") {
    throw new RegistrarError(
      "WRAPPER_UNSUPPORTED_FOR_HTTP",
      `Cannot apply --wrapper to HTTP transport (${transport.url}); command wrappers only apply to stdio servers.`,
    );
  }
  return {
    kind: "stdio",
    command: wrapperCommand,
    args: [...wrapperArgs, transport.command, ...transport.args],
    ...(transport.env === undefined ? {} : { env: transport.env }),
  };
}
