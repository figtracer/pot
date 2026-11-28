// The bot's reasoning: one Claude call with tools, looped until it answers.

import Anthropic from '@anthropic-ai/sdk'

export type ToolSpec = {
  name: string
  description: string
  input_schema: { type: 'object'; properties: Record<string, unknown>; required?: string[] }
}

export type Thought = {
  system: string
  /** What was said to the bot, with the recent chat for context. */
  text: string
  tools: ToolSpec[]
  /** Runs one tool and returns what the model should read back. */
  run(name: string, input: Record<string, unknown>): Promise<string>
}

/** Thinks about one message and returns the reply to post. */
export type Brain = (thought: Thought) => Promise<string>

/** A brain on the Claude API. The loop runs here, next to the pot's store. */
export function claude(apiKey: string, model = 'claude-opus-5-5'): Brain {
  const client = new Anthropic({ apiKey })

  return async ({ system, text, tools, run }) => {
    const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: 'user', content: text }]
    // A request seldom needs more than two tools; the cap stops a loop that will not end.
    for (let turn = 0; turn < 6; turn++) {
      const response = await client.beta.messages.create({
        model,
        max_tokens: 16000,
        // A chat wants a quick answer more than a deep one.
        output_config: { effort: 'low' },
        // If the model declines for a policy reason, the API retries on a fallback model.
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        system,
        tools,
        messages,
      })

      if (response.stop_reason === 'refusal') return 'I can’t help with that one.'

      const calls = response.content.filter(
        (block): block is Anthropic.Beta.BetaToolUseBlock => block.type === 'tool_use',
      )
      if (response.stop_reason !== 'tool_use' || !calls.length) {
        return response.content
          .flatMap((block) => (block.type === 'text' ? [block.text] : []))
          .join('\n')
          .trim()
      }

      // The whole content goes back unchanged, thinking blocks included.
      messages.push({ role: 'assistant', content: response.content })
      const results: Anthropic.Beta.BetaToolResultBlockParam[] = []
      for (const call of calls) {
        let content: string
        let failed = false
        try {
          content = await run(call.name, call.input as Record<string, unknown>)
        } catch (error) {
          content = error instanceof Error ? error.message : String(error)
          failed = true
        }
        results.push({ type: 'tool_result', tool_use_id: call.id, content, is_error: failed })
      }
      messages.push({ role: 'user', content: results })
    }
    return 'That took too many steps. Try asking for one thing at a time.'
  }
}
