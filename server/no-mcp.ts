// mppx loads the MCP SDK only to answer a composed payment over MCP, which the
// pot server never does. The Worker's bundler still needs a module under that
// name, so `wrangler.jsonc` points the name here.

export class McpError extends Error {
  constructor() {
    super('The pot server does not speak MCP.')
  }
}
