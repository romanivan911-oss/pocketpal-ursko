import * as RNFS from '@dr.pogodin/react-native-fs';
import type {
  SystemPromptContext,
  TalentEngine,
  TalentExecuteContext,
  TalentResult,
  ToolDefinition,
} from './types';

const memoryDir = () => `${RNFS.DocumentDirectoryPath}/memory`;
const memoryFile = (palId: string) => `${memoryDir()}/${palId}.md`;

export class MemoryEngine implements TalentEngine {
  readonly name = 'memory';

  async execute(
    args: Record<string, any>,
    ctx?: TalentExecuteContext,
  ): Promise<TalentResult> {
    const palId = ctx?.palId;
    if (!palId) {
      const errMsg = 'no active pal';
      return {type: 'error', summary: `memory: ${errMsg}`, errorMessage: errMsg};
    }

    const dir = memoryDir();
    if (!(await RNFS.exists(dir))) {
      await RNFS.mkdir(dir);
    }
    const file = memoryFile(palId);

    if (args.action === 'save') {
      const text = typeof args.text === 'string' ? args.text.trim() : '';
      if (!text) {
        return {
          type: 'error',
          summary: 'memory: save requires non-empty "text"',
          errorMessage: 'empty text',
        };
      }
      await RNFS.appendFile(file, `- ${text}\n`, 'utf8');
      return {type: 'text', summary: 'Saved to memory.'};
    }

    if (args.action === 'read') {
      const content = (await RNFS.exists(file))
        ? await RNFS.readFile(file, 'utf8')
        : '';
      return {
        type: 'text',
        summary: content.trim() || 'Memory is empty.',
      };
    }

    const errMsg = `unknown action "${args.action}"`;
    return {type: 'error', summary: `memory: ${errMsg}`, errorMessage: errMsg};
  }

  toToolDefinition(): ToolDefinition {
    return {
      type: 'function',
      function: {
        name: 'memory',
        description:
          'Persistent notes for this assistant. Use action "save" to store a short fact the user asks you to remember or a stable preference, written as compact "key: value | key: value" (e.g. "lang: ru | style: brief"). Use action "read" to recall stored notes.',
        parameters: {
          type: 'object',
          properties: {
            action: {type: 'string', enum: ['save', 'read']},
            text: {
              type: 'string',
              description: 'Short note to store. Required for action "save".',
            },
          },
          required: ['action'],
        },
      },
    };
  }

  systemPromptFragment(_ctx: SystemPromptContext): string {
    return 'You have a persistent memory tool named "memory". When the user asks you to remember something, call it with action "save". When the user asks about something you may have stored earlier, call it with action "read" before answering.';
  }
}
