import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";

const MAX_NOTE_BYTES = 100 * 1024;
const DEFAULT_NOTES_DATA_DIR = "./data/notes";

type NoteMetadata = {
  id: string;
  title: string;
  fileName: string;
  path: string;
  createdAt: string;
  tags: string[];
};

type ParsedNote = NoteMetadata & {
  content: string;
  fullText: string;
};

function jsonContent(value: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(value, null, 2)
      }
    ]
  };
}

function jsonContentWithResource(value: unknown, filePath: string, text: string) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(value, null, 2)
      },
      {
        type: "resource" as const,
        resource: {
          uri: pathToFileURL(filePath).href,
          mimeType: "text/markdown",
          text
        },
        annotations: {
          audience: ["assistant" as const],
          priority: 1
        }
      }
    ]
  };
}

function errorContent(error: unknown) {
  return jsonContent({
    error: {
      type: "server_error",
      message: error instanceof Error ? error.message : String(error)
    }
  });
}

async function runTool<T>(handler: () => Promise<T>) {
  try {
    return jsonContent(await handler());
  } catch (error) {
    return errorContent(error);
  }
}

function getNotesDirectory() {
  return resolve(process.cwd(), process.env.NOTES_DATA_DIR || DEFAULT_NOTES_DATA_DIR);
}

function assertInsideNotesDirectory(filePath: string) {
  const notesDir = getNotesDirectory();
  const relativePath = relative(notesDir, filePath);

  if (relativePath.startsWith("..") || relativePath === "" || resolve(filePath) === notesDir) {
    throw new Error("Resolved note path is outside NOTES_DATA_DIR.");
  }
}

function publicPath(filePath: string) {
  return relative(process.cwd(), filePath).split("\\").join("/");
}

function transliterate(value: string) {
  const map: Record<string, string> = {
    а: "a",
    б: "b",
    в: "v",
    г: "g",
    д: "d",
    е: "e",
    ё: "e",
    ж: "zh",
    з: "z",
    и: "i",
    й: "y",
    к: "k",
    л: "l",
    м: "m",
    н: "n",
    о: "o",
    п: "p",
    р: "r",
    с: "s",
    т: "t",
    у: "u",
    ф: "f",
    х: "h",
    ц: "c",
    ч: "ch",
    ш: "sh",
    щ: "sch",
    ы: "y",
    э: "e",
    ю: "yu",
    я: "ya",
    ъ: "",
    ь: ""
  };

  return value
    .toLowerCase()
    .split("")
    .map((char) => map[char] ?? char)
    .join("");
}

function slugify(title: string) {
  const slug = transliterate(title)
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);

  return slug || "note";
}

function todayPrefix() {
  return new Date().toISOString().slice(0, 10);
}

async function fileExists(filePath: string) {
  try {
    await stat(filePath);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return false;
    }

    throw error;
  }
}

async function createUniqueFileName(title: string) {
  const notesDir = getNotesDirectory();
  const baseId = `${todayPrefix()}-${slugify(title)}`;

  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const suffix = attempt === 0 ? "" : `-${attempt + 1}`;
    const id = `${baseId}${suffix}`;
    const fileName = `${id}.md`;
    const filePath = resolve(notesDir, fileName);
    assertInsideNotesDirectory(filePath);

    if (!(await fileExists(filePath))) {
      return { id, fileName, filePath };
    }
  }

  throw new Error("Could not create a unique note file name.");
}

function cleanTags(tags: string[] | undefined) {
  return [...new Set((tags ?? []).map((tag) => tag.trim()).filter(Boolean))].slice(0, 20);
}

function escapeFrontmatterValue(value: string) {
  return value.replace(/\r?\n/g, " ").trim();
}

function buildMarkdown(title: string, content: string, tags: string[], createdAt: string) {
  const tagLines = tags.map((tag) => `  - ${escapeFrontmatterValue(tag)}`);

  return [
    "---",
    `title: ${escapeFrontmatterValue(title)}`,
    `createdAt: ${createdAt}`,
    "tags:",
    ...(tagLines.length ? tagLines : ["  -"]),
    "---",
    "",
    `# ${title}`,
    "",
    content.trimEnd(),
    ""
  ].join("\n");
}

function parseFrontmatter(text: string) {
  if (!text.startsWith("---\n")) {
    return { title: "", createdAt: "", tags: [] as string[], body: text };
  }

  const endIndex = text.indexOf("\n---\n", 4);

  if (endIndex === -1) {
    return { title: "", createdAt: "", tags: [] as string[], body: text };
  }

  const rawFrontmatter = text.slice(4, endIndex);
  const body = text.slice(endIndex + "\n---\n".length);
  const lines = rawFrontmatter.split(/\r?\n/);
  const tags: string[] = [];
  let title = "";
  let createdAt = "";
  let inTags = false;

  for (const line of lines) {
    if (line.startsWith("title:")) {
      title = line.slice("title:".length).trim();
      inTags = false;
      continue;
    }

    if (line.startsWith("createdAt:")) {
      createdAt = line.slice("createdAt:".length).trim();
      inTags = false;
      continue;
    }

    if (line.trim() === "tags:") {
      inTags = true;
      continue;
    }

    if (inTags) {
      const match = /^\s*-\s*(.*)$/.exec(line);
      const tag = match?.[1]?.trim();

      if (tag) {
        tags.push(tag);
      }
    }
  }

  return { title, createdAt, tags, body };
}

function noteContentFromBody(body: string, title: string) {
  const normalizedTitle = title.trim();
  const lines = body.replace(/^\s+/, "").split(/\r?\n/);

  if (normalizedTitle && lines[0] === `# ${normalizedTitle}`) {
    return lines.slice(1).join("\n").replace(/^\s+/, "").trimEnd();
  }

  return body.trim();
}

function idFromFileName(fileName: string) {
  return fileName.replace(/\.md$/i, "");
}

function resolveNoteFile(input: { id?: string; fileName?: string }) {
  const requestedName = input.fileName ?? `${input.id ?? ""}.md`;
  const safeFileName = basename(requestedName);

  if (!/^[a-z0-9][a-z0-9-]*\.md$/i.test(safeFileName) || safeFileName !== requestedName) {
    throw new Error("Note id or fileName is invalid.");
  }

  const filePath = resolve(getNotesDirectory(), safeFileName);
  assertInsideNotesDirectory(filePath);
  return filePath;
}

async function readNoteByPath(filePath: string): Promise<ParsedNote> {
  assertInsideNotesDirectory(filePath);

  const fullText = await readFile(filePath, "utf8");
  const parsed = parseFrontmatter(fullText);
  const fileName = basename(filePath);
  const id = idFromFileName(fileName);
  const title = parsed.title || id;
  const stats = await stat(filePath);

  return {
    id,
    title,
    fileName,
    path: publicPath(filePath),
    createdAt: parsed.createdAt || stats.birthtime.toISOString(),
    tags: parsed.tags,
    content: noteContentFromBody(parsed.body, title),
    fullText
  };
}

async function saveNote(input: { title: string; content: string; tags?: string[] }) {
  const title = input.title.trim();
  const content = input.content.trim();

  if (!title) {
    throw new Error("title is required.");
  }

  if (!content) {
    throw new Error("content is required.");
  }

  if (Buffer.byteLength(content, "utf8") > MAX_NOTE_BYTES) {
    throw new Error(`content is too large. Maximum size is ${MAX_NOTE_BYTES} bytes.`);
  }

  const notesDir = getNotesDirectory();
  await mkdir(notesDir, { recursive: true });

  const tags = cleanTags(input.tags);
  const createdAt = new Date().toISOString();
  const markdown = buildMarkdown(title, content, tags, createdAt);
  const { id, fileName, filePath } = await createUniqueFileName(title);

  await writeFile(filePath, markdown, { encoding: "utf8", flag: "wx" });

  const response: NoteMetadata = {
    id,
    title,
    fileName,
    path: publicPath(filePath),
    createdAt,
    tags
  };

  return { response, filePath, markdown };
}

async function readNote(input: { id?: string; fileName?: string }) {
  if (!input.id && !input.fileName) {
    throw new Error("Either id or fileName is required.");
  }

  return readNoteByPath(resolveNoteFile(input));
}

async function listNotes(limit: number) {
  const notesDir = getNotesDirectory();
  await mkdir(notesDir, { recursive: true });

  const entries = await readdir(notesDir, { withFileTypes: true });
  const parsedNotes = await Promise.all(
    entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
      .map(async (entry) => readNoteByPath(resolve(notesDir, entry.name)))
  );

  parsedNotes.sort((left, right) => right.createdAt.localeCompare(left.createdAt));

  return {
    notes: parsedNotes.slice(0, limit).map(({ content: _content, fullText: _fullText, ...note }) => note)
  };
}

export function createNotesMcpServer() {
  const server = new McpServer({
    name: "notes-mcp",
    version: "0.1.0"
  });

  server.registerTool(
    "notes_save",
    {
      title: "Save Markdown note",
      description: "Save a Markdown note/report into NOTES_DATA_DIR and return metadata plus the saved file resource.",
      inputSchema: z.object({
        title: z.string().min(1).max(200),
        content: z.string().min(1).max(MAX_NOTE_BYTES),
        tags: z.array(z.string().min(1).max(50)).max(20).optional().default([])
      })
    },
    async (args) => {
      try {
        const { response, filePath, markdown } = await saveNote(args);
        return jsonContentWithResource(response, filePath, markdown);
      } catch (error) {
        return errorContent(error);
      }
    }
  );

  server.registerTool(
    "notes_read",
    {
      title: "Read Markdown note",
      description: "Read a Markdown note by id or fileName from NOTES_DATA_DIR.",
      inputSchema: z
        .object({
          id: z.string().min(1).max(120).optional(),
          fileName: z.string().min(1).max(140).optional()
        })
        .refine((value) => Boolean(value.id || value.fileName), "Either id or fileName is required.")
    },
    async (args) => runTool(async () => {
      const note = await readNote(args);
      return {
        id: note.id,
        title: note.title,
        fileName: note.fileName,
        path: note.path,
        createdAt: note.createdAt,
        tags: note.tags,
        content: note.content
      };
    })
  );

  server.registerTool(
    "notes_list",
    {
      title: "List Markdown notes",
      description: "List recent Markdown notes from NOTES_DATA_DIR.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(100).optional().default(20)
      })
    },
    async (args) => runTool(async () => listNotes(args.limit))
  );

  return server;
}
