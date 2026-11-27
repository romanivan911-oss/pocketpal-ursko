import * as RNFS from '@dr.pogodin/react-native-fs';
import type {
  SystemPromptContext,
  TalentEngine,
  TalentExecuteContext,
  TalentResult,
  ToolDefinition,
} from './types';

const MAX_MATCHES = 5;
const MAX_RESULT_CHARS = 600;
const JOURNAL_FILE = /^journal_\d{4}-\d{2}\.md$/;
const DATE_PATTERN = /^\d{4}-\d{2}(-\d{2})?$/;

const pad = (n: number) => String(n).padStart(2, '0');
const journalDir = (palId: string) =>
  `${RNFS.DocumentDirectoryPath}/memory/${palId}`;
const monthFile = (palId: string, yearMonth: string) =>
  `${journalDir(palId)}/journal_${yearMonth}.md`;

async function journalFilesNewestFirst(
  palId: string,
  yearMonth?: string,
): Promise<string[]> {
  const dir = journalDir(palId);
  if (!(await RNFS.exists(dir))) {
    return [];
  }
  if (yearMonth) {
    const file = monthFile(palId, yearMonth);
    return (await RNFS.exists(file)) ? [file] : [];
  }
  return (await RNFS.readDir(dir))
    .map(item => item.name)
    .filter(name => JOURNAL_FILE.test(name))
    .sort()
    .reverse()
    .map(name => `${dir}/${name}`);
}

function collectNewestHits(
  entriesNewestFirst: string[],
  matches: (line: string) => boolean,
): string[] {
  const hits: string[] = [];
  let chars = 0;
  for (const line of entriesNewestFirst) {
    if (!matches(line)) {
      continue;
    }
    if (chars + line.length > MAX_RESULT_CHARS) {
      break;
    }
    hits.push(line);
    chars += line.length + 1;
    if (hits.length >= MAX_MATCHES) {
      break;
    }
  }
  return hits;
}

/**
 * Append-only dated journal per Pal. Entries are never loaded into context
 * wholesale: the model only gets matches for an explicit query, newest first,
 * capped at MAX_MATCHES lines and MAX_RESULT_CHARS characters.
 */
export class JournalEngine implements TalentEngine {
  readonly name = 'journal';

  async execute(
    args: Record<string, any>,
    ctx?: TalentExecuteContext,
  ): Promise<TalentResult> {
    const palId = ctx?.palId;
    if (!palId) {
      const errMsg = 'no active pal';
      return {type: 'error', summary: `journal: ${errMsg}`, errorMessage: errMsg};
    }

    if (args.action === 'append') {
      const text = typeof args.text === 'string' ? args.text.trim() : '';
      if (!text) {
        return {
          type: 'error',
          summary: 'journal: append requires non-empty "text"',
          errorMessage: 'empty text',
        };
      }
      const now = new Date();
      const yearMonth = `${now.getFullYear()}-${pad(now.getMonth() + 1)}`;
      const stamp = `${yearMonth}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
      const line = `- ${stamp} | ${text.replace(/\s*\n\s*/g, ' ')}\n`;
      const dir = journalDir(palId);
      if (!(await RNFS.exists(dir))) {
        await RNFS.mkdir(dir);
      }
      await RNFS.appendFile(monthFile(palId, yearMonth), line, 'utf8');
      return {type: 'text', summary: 'Journal entry added.'};
    }

    if (args.action === 'search') {
      const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
      const date = typeof args.date === 'string' ? args.date.trim() : '';
      if (!query && !date) {
        return {
          type: 'error',
          summary: 'journal: search requires "query" or "date"',
          errorMessage: 'no query or date',
        };
      }
      if (date && !DATE_PATTERN.test(date)) {
        return {
          type: 'error',
          summary: 'journal: "date" must be YYYY-MM or YYYY-MM-DD',
          errorMessage: 'bad date',
        };
      }

      const files = await journalFilesNewestFirst(
        palId,
        date ? date.slice(0, 7) : undefined,
      );
      const entries: string[] = [];
      for (const file of files) {
        const lines = (await RNFS.readFile(file, 'utf8'))
          .split('\n')
          .filter(line => line.startsWith('- '));
        entries.push(...lines.reverse());
      }

      const hits = collectNewestHits(
        entries,
        line =>
          (!date || line.slice(2).startsWith(date)) &&
          (!query || line.toLowerCase().includes(query)),
      );
      return {
        type: 'text',
        summary: hits.length ? hits.join('\n') : 'No journal entries found.',
      };
    }

    const errMsg = `unknown action "${args.action}"`;
    return {type: 'error', summary: `journal: ${errMsg}`, errorMessage: errMsg};
  }

  toToolDefinition(): ToolDefinition {
    return {
      type: 'function',
      function: {
        name: 'journal',
        description:
          'Dated archive log for this Pal. Action "append" adds one short line; use it only for events worth logging. Action "search" returns up to 5 matching past entries, newest first; use it only when the user asks about the past.',
        parameters: {
          type: 'object',
          properties: {
            action: {type: 'string', enum: ['append', 'search']},
            text: {
              type: 'string',
              description:
                'One telegraphic line, e.g. "task: call dentist | due: 06-20". Required for action "append".',
            },
            query: {
              type: 'string',
              description: 'Keyword to find in entries. Used by action "search".',
            },
            date: {
              type: 'string',
              description:
                'Date filter, YYYY-MM or YYYY-MM-DD. Used by action "search".',
            },
          },
          required: ['action'],
        },
      },
    };
  }

  systemPromptFragment(_ctx: SystemPromptContext): string {
    return 'You have a dated journal tool named "journal". Journal entries are not in your context; call action "search" only when the user asks about something from the past. Log with action "append" only when asked or when an event clearly matters later.';
  }
}
