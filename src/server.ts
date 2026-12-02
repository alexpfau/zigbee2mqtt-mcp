import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Logger } from "./config.js";
import { render, toolErrorText } from "./render.js";
import type { ToolContext, ToolDef } from "./tools.js";

export const SERVER_NAME = "zigbee2mqtt-mcp";
export const SERVER_TITLE = "Zigbee2MQTT MCP";

/**
 * Builds an MCP server over the given tools. A server binds to one transport,
 * so stdio builds one for the process and HTTP builds one per request; they
 * all share the context, and with it the single MQTT client.
 */
export function createServer(
  ctx: ToolContext,
  tools: ToolDef[],
  log: Logger,
  version: string,
  name: string = SERVER_NAME,
): Server {
  const { config, configError } = ctx;
  const byName = new Map(tools.map((tool) => [tool.name, tool]));

  const server = new Server(
    // Clients that show a display name use the title. Home Assistant before
    // 2026.12 shows only the name, so the Home Assistant app passes the title
    // as its name too.
    { name, title: SERVER_TITLE, version },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map(({ name, description, inputSchema, annotations }) => ({
      name,
      description,
      inputSchema,
      annotations,
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const tool = byName.get(request.params.name);

    // The connection diagnostic has to survive a missing URL: that is the most
    // common misconfiguration, and it is the tool a user reaches for.
    if (configError && !tool?.runsUnconfigured) {
      return {
        isError: true,
        content: [{ type: "text" as const, text: configError }],
      };
    }

    if (!tool) {
      const known = [...byName.keys()].join(", ");
      return {
        isError: true,
        content: [
          {
            type: "text" as const,
            text:
              `Unknown tool '${request.params.name}'. Available tools: ${known}. ` +
              `Write mode is '${config.writeMode}'; raise Z2M_WRITE_MODE to expose more.`,
          },
        ],
      };
    }

    try {
      const result = await tool.handler(request.params.arguments ?? {}, ctx);
      return {
        content: [{ type: "text" as const, text: render(result, tool.narrowHint) }],
      };
    } catch (error) {
      const text = toolErrorText(tool.name, error, config);
      log.error(text);
      return { isError: true, content: [{ type: "text" as const, text }] };
    }
  });

  return server;
}
