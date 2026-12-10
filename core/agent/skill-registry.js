import { lstat, open, readFile, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { AgentError } from "./policies.js";
import { SessionManager } from "./session-manager.js";

const SKILLS_DIRECTORY = "skills";
const RESOURCE_DIRECTORIES = new Set(["references", "assets", "scripts"]);
const MAX_SKILL_DOCUMENT_BYTES = 256 * 1024;
const MAX_FRONTMATTER_BYTES = 16 * 1024;
const MAX_RESOURCE_BYTES = 512 * 1024;
const MAX_SKILLS = 256;
const MAX_RESOURCE_FILES_PER_SKILL = 512;

const RESOURCE_TYPES = new Map([
  [".md", "text/markdown"],
  [".txt", "text/plain"],
  [".json", "application/json"],
  [".yaml", "text/yaml"],
  [".yml", "text/yaml"],
  [".csv", "text/csv"],
  [".xml", "application/xml"],
  [".html", "text/html"],
  [".css", "text/css"],
  [".js", "text/javascript"],
  [".ts", "text/plain"],
  [".py", "text/x-python"],
  [".sh", "text/x-shellscript"],
  [".ps1", "text/plain"],
  [".bat", "text/plain"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".gif", "image/gif"],
  [".pdf", "application/pdf"],
  [".bin", "application/octet-stream"],
]);

export async function loadSkillRegistry(projectRoot, options = {}) {
  const skillsRoot = path.resolve(projectRoot, SKILLS_DIRECTORY);
  const entries = await readdir(skillsRoot, { withFileTypes: true });
  const directories = entries
    .filter((entry) => entry.isDirectory())
    .sort((left, right) => left.name.localeCompare(right.name));

  if (directories.length > MAX_SKILLS) {
    throw new Error(`Skill directory contains more than ${MAX_SKILLS} skills.`);
  }

  const skills = new Map();
  for (const directory of directories) {
    const skillDirectory = path.join(skillsRoot, directory.name);
    const skillFile = path.join(skillDirectory, "SKILL.md");
    let metadata;
    try {
      metadata = await readSkillMetadata(skillFile, skillDirectory, directory.name);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }

    if (options.registeredToolIds && metadata.requiredToolIds.some(
      (toolId) => !options.registeredToolIds?.includes(toolId),
    )) {
      throw new Error(`Skill ${metadata.id} references an unregistered tool.`);
    }

    const resourcePaths = await discoverResourcePaths(skillDirectory);
    skills.set(metadata.id, {
      ...metadata,
      skillDirectory,
      skillFile,
      resourcePaths,
    });
  }

  return createSkillRegistry(skills, options);
}

export function parseSkillDocument(source, { folderName } = {}) {
  if (typeof source !== "string" || Buffer.byteLength(source, "utf8") > MAX_SKILL_DOCUMENT_BYTES) {
    throw new Error("Skill document must be a string no larger than 256 KiB.");
  }
  const { metadata, body } = splitSkillDocument(source, { folderName });
  const instructions = body.trim();
  if (!instructions) throw new Error("Skill instructions cannot be empty.");
  return { ...metadata, instructions };
}

export function parseSkillMetadata(source, { folderName } = {}) {
  return splitSkillDocument(source, { folderName }).metadata;
}

function splitSkillDocument(source, { folderName } = {}) {
  if (typeof source !== "string" || Buffer.byteLength(source, "utf8") > MAX_SKILL_DOCUMENT_BYTES) {
    throw new Error("Skill document must be a string no larger than 256 KiB.");
  }
  const normalized = source.replace(/^\uFEFF/, "");
  const match = normalized.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/);
  if (!match) throw new Error("Skill document must have YAML frontmatter delimiters.");
  if (Buffer.byteLength(match[1], "utf8") > MAX_FRONTMATTER_BYTES) {
    throw new Error("Skill frontmatter exceeds the 16 KiB size limit.");
  }

  const frontmatter = parseFrontmatter(match[1]);
  const allowedFields = new Set([
    "name",
    "description",
    "license",
    "compatibility",
    "metadata",
    "allowed-tools",
    "id",
    "requiredToolIds",
  ]);
  if ([...frontmatter.keys()].some((key) => !allowedFields.has(key))) {
    throw new Error("Skill frontmatter contains unsupported metadata.");
  }

  const name = frontmatter.get("name");
  const description = frontmatter.get("description");
  const id = frontmatter.get("id") ?? name;
  const license = optionalString(frontmatter.get("license"), "license");
  const compatibility = optionalString(
    frontmatter.get("compatibility"),
    "compatibility",
    500,
  );
  const metadata = frontmatter.get("metadata") ?? {};
  const allowedTools = optionalString(
    frontmatter.get("allowed-tools"),
    "allowed-tools",
  );
  const requiredToolIds = parseLegacyToolIds(
    frontmatter.get("requiredToolIds"),
  );

  if (
    typeof name !== "string" ||
    name.length > 64 ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) ||
    typeof description !== "string" ||
    description.trim().length === 0 ||
    description.length > 1024 ||
    id !== name ||
    (folderName !== undefined && name !== folderName) ||
    !isStringMap(metadata)
  ) {
    throw new Error("Skill name, description, folder, or metadata is invalid.");
  }

  const metadataResult = {
    id: name,
    name,
    description: description.trim(),
    ...(license !== undefined ? { license } : {}),
    ...(compatibility !== undefined ? { compatibility } : {}),
    metadata,
    ...(allowedTools !== undefined ? { allowedTools } : {}),
    requiredToolIds,
  };
  return { metadata: metadataResult, body: match[2] };
}

function parseFrontmatter(source) {
  const lines = source.split(/\r?\n/);
  const result = new Map();
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim() || line.trimStart().startsWith("#")) {
      index += 1;
      continue;
    }
    const field = line.match(/^([A-Za-z][A-Za-z0-9-]*):(?:[ \t]*(.*))?$/);
    if (!field || result.has(field[1])) {
      throw new Error("Skill frontmatter contains invalid or duplicate metadata.");
    }

    const [, key, rawValue = ""] = field;
    const cleanValue = stripYamlComment(rawValue.trim());
    if (key === "metadata" && cleanValue === "{}") {
      result.set(key, {});
      index += 1;
      continue;
    }
    if (key === "metadata" && cleanValue.startsWith("{")) {
      result.set(key, parseFlowMapping(cleanValue));
      index += 1;
      continue;
    }
    if (key === "metadata" && cleanValue === "") {
      const nested = new Map();
      index += 1;
      while (
        index < lines.length &&
        (!lines[index].trim() || isIndented(lines[index]))
      ) {
        const nestedLine = lines[index];
        if (!nestedLine.trim() || nestedLine.trimStart().startsWith("#")) {
          index += 1;
          continue;
        }
        const entry = nestedLine.match(/^[ \t]+([A-Za-z0-9_.-]+):(?:[ \t]*(.*))?$/);
        if (!entry || nested.has(entry[1])) {
          throw new Error("Skill metadata must be a simple YAML key-value map.");
        }
        const value = parseScalar(entry[2] ?? "");
        if (typeof value !== "string") {
          throw new Error("Skill metadata values must be strings.");
        }
        nested.set(entry[1], value);
        index += 1;
      }
      result.set(key, Object.fromEntries(nested));
      continue;
    }

    if (key === "description" && /^[>|][+-]?$/.test(rawValue.trim())) {
      const block = [];
      index += 1;
      while (index < lines.length && (isIndented(lines[index]) || !lines[index].trim())) {
        block.push(lines[index].replace(/^[ \t]{1,2}/, ""));
        index += 1;
      }
      result.set(key, rawValue.trim().startsWith(">") ? foldYamlBlock(block) : block.join("\n").trim());
      continue;
    }

    let value = parseScalar(rawValue);
    if (
      typeof value === "string" &&
      key === "description" &&
      !rawValue.trim().startsWith('"') &&
      !rawValue.trim().startsWith("'")
    ) {
      const continuation = [];
      while (
        index + 1 < lines.length &&
        (!lines[index + 1].trim() || isIndented(lines[index + 1]))
      ) {
        index += 1;
        if (lines[index].trim()) continuation.push(lines[index].trim());
      }
      if (continuation.length) value = [value, ...continuation].join(" ");
    }
    result.set(key, value);
    index += 1;
  }
  return result;
}

function parseFlowMapping(source) {
  if (!source.endsWith("}")) {
    throw new Error("Skill metadata contains an invalid flow mapping.");
  }
  const entries = splitYamlFlowValues(source.slice(1, -1));
  const metadata = {};
  for (const entry of entries) {
    const separator = entry.indexOf(":");
    if (separator <= 0) {
      throw new Error("Skill metadata must be a key-value mapping.");
    }
    const key = entry.slice(0, separator).trim();
    if (!/^[A-Za-z0-9_.-]+$/.test(key) || Object.hasOwn(metadata, key)) {
      throw new Error("Skill metadata contains an invalid or duplicate key.");
    }
    const value = parseScalar(entry.slice(separator + 1));
    if (typeof value !== "string") {
      throw new Error("Skill metadata values must be strings.");
    }
    metadata[key] = value;
  }
  return metadata;
}

function splitYamlFlowValues(source) {
  const values = [];
  let start = 0;
  let quote = "";
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (quote === '"' && char === "\\") {
      index += 1;
      continue;
    }
    if ((char === '"' || char === "'") && (!quote || quote === char)) {
      quote = quote ? "" : char;
    } else if (char === "," && !quote) {
      values.push(source.slice(start, index).trim());
      start = index + 1;
    }
  }
  const tail = source.slice(start).trim();
  if (tail) values.push(tail);
  return values;
}

function parseScalar(source) {
  const value = stripYamlComment(source.trim());
  if (value.startsWith('"')) {
    try {
      const parsed = JSON.parse(value);
      if (typeof parsed !== "string") throw new Error();
      return parsed;
    } catch {
      throw new Error("Skill frontmatter contains an invalid quoted string.");
    }
  }
  if (value.startsWith("'")) {
    if (!value.endsWith("'") || value.length < 2) {
      throw new Error("Skill frontmatter contains an invalid quoted string.");
    }
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (/^(?:null|~)$/i.test(value)) return null;
  if (/^(?:true|false)$/i.test(value)) return value.toLowerCase() === "true";
  if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value)) {
    return Number(value);
  }
  return value;
}

function stripYamlComment(value) {
  let quote = "";
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (quote === '"' && char === "\\" ) {
      index += 1;
      continue;
    }
    if ((char === '"' || char === "'") && (!quote || quote === char)) {
      quote = quote ? "" : char;
    } else if (char === "#" && !quote && (index === 0 || /\s/.test(value[index - 1]))) {
      return value.slice(0, index).trimEnd();
    }
  }
  return value;
}

function foldYamlBlock(lines) {
  return lines
    .join("\n")
    .replace(/[ \t]*\n[ \t]*/g, " ")
    .trim();
}

function isIndented(line) {
  return /^[ \t]/.test(line);
}

function optionalString(value, field, maxLength = 4096) {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maxLength) {
    throw new Error(`Skill ${field} must be a non-empty string of at most ${maxLength} characters.`);
  }
  return value.trim();
}

function isStringMap(value) {
  return typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((item) => typeof item === "string");
}

function parseLegacyToolIds(value) {
  if (value === undefined || value === "[]") return [];
  if (typeof value !== "string" || !/^\[(?:\s*[a-z][a-z0-9._-]{1,63}(?:\s*,\s*[a-z][a-z0-9._-]{1,63})*)?\s*\]$/.test(value)) {
    throw new Error("Legacy requiredToolIds must be a bracketed list of tool IDs.");
  }
  return value.slice(1, -1).split(",").map((toolId) => toolId.trim()).filter(Boolean);
}

async function discoverResourcePaths(skillDirectory) {
  const paths = [];
  for (const directory of RESOURCE_DIRECTORIES) {
    const base = path.join(skillDirectory, directory);
    let entries;
    try {
      entries = await readdir(base, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    await walkResourceDirectory(base, directory, entries, paths, 0);
  }
  if (paths.length > MAX_RESOURCE_FILES_PER_SKILL) {
    throw new Error(`Skill resource directory exceeds ${MAX_RESOURCE_FILES_PER_SKILL} files.`);
  }
  return paths.sort();
}

async function walkResourceDirectory(currentDirectory, relative, entries, paths, depth) {
  if (depth > 8) throw new Error("Skill resource directory nesting is too deep.");
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const resourcePath = `${relative}/${entry.name}`;
    if (entry.isDirectory()) {
      const childDirectory = path.join(currentDirectory, entry.name);
      const children = await readdir(childDirectory, { withFileTypes: true });
      await walkResourceDirectory(childDirectory, resourcePath, children, paths, depth + 1);
    } else if (entry.isFile()) {
      paths.push(resourcePath);
      if (paths.length > MAX_RESOURCE_FILES_PER_SKILL) {
        throw new Error(`Skill resource directory exceeds ${MAX_RESOURCE_FILES_PER_SKILL} files.`);
      }
    }
  }
}

async function readSkillDocument(skillFile, skillDirectory) {
  const resolvedRoot = await realpath(skillDirectory);
  const resolvedFile = await realpath(skillFile);
  if (!isWithin(resolvedRoot, resolvedFile)) {
    throw new Error("Skill document must be inside its skill directory.");
  }
  const stat = await lstat(resolvedFile);
  if (!stat.isFile() || stat.size > MAX_SKILL_DOCUMENT_BYTES) {
    throw new Error("Skill document must be a regular file no larger than 256 KiB.");
  }
  return readFile(resolvedFile, "utf8");
}

async function readSkillMetadata(skillFile, skillDirectory, folderName) {
  const resolvedRoot = await realpath(skillDirectory);
  const resolvedFile = await realpath(skillFile);
  if (!isWithin(resolvedRoot, resolvedFile)) {
    throw new Error("Skill document must be inside its skill directory.");
  }
  const stat = await lstat(resolvedFile);
  if (!stat.isFile()) throw new Error("Skill document must be a regular file.");

  const handle = await open(resolvedFile, "r");
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const chunk = Buffer.alloc(1024);
    let position = 0;
    let source = "";
    while (position <= MAX_FRONTMATTER_BYTES) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
      if (bytesRead === 0) break;
      position += bytesRead;
      source += decoder.decode(chunk.subarray(0, bytesRead), { stream: true });
      if (/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.test(source)) {
        return parseSkillMetadata(source, { folderName });
      }
    }
    decoder.decode();
    throw new Error("Skill frontmatter is missing or exceeds the 16 KiB size limit.");
  } finally {
    await handle.close();
  }
}

export function createSkillRegistry(
  skillMap,
  { sessionManager = new SessionManager(), registeredToolIds } = {},
) {
  if (registeredToolIds) {
    const knownToolIds = new Set(registeredToolIds);
    for (const skill of skillMap.values()) {
      if (skill.requiredToolIds.some((id) => !knownToolIds.has(id))) {
        throw new Error(`Skill ${skill.id} references an unregistered tool.`);
      }
    }
  }

  function getAllowedSkill(skillId, allowedSkillIds) {
    const skill = skillMap.get(skillId);
    if (!skill) {
      throw new AgentError(404, "SKILL_NOT_FOUND", "Skill is not registered.");
    }
    if (!allowedSkillIds.includes(skillId)) {
      throw new AgentError(403, "SKILL_FORBIDDEN", "Skill is not allowed for this client.");
    }
    return skill;
  }

  return {
    sessionManager,
    activate(clientId, sessionId, skillId, enabled, allowedSkillIds) {
      const skill = getAllowedSkill(skillId, allowedSkillIds);
      const session = sessionManager.getOrCreate(clientId, sessionId);
      if (enabled) session.activeSkillIds.add(skillId);
      else session.activeSkillIds.delete(skillId);
      return {
        id: skillId,
        name: skill.name,
        enabled,
        requiredToolIds: [...skill.requiredToolIds],
      };
    },
    activeFor(clientId, sessionId, requestedIds = [], allowedSkillIds) {
      const current = sessionManager.get(clientId, sessionId)?.activeSkillIds ?? new Set();
      const selected = new Set([...current, ...requestedIds]);
      return [...selected].map((skillId) => {
        const skill = getAllowedSkill(skillId, allowedSkillIds);
        if (!current.has(skillId)) {
          throw new AgentError(422, "SKILL_NOT_ACTIVE", "Skill must be activated for this session first.");
        }
        return skill;
      });
    },
    resolve(skillId, allowedSkillIds) {
      return getAllowedSkill(skillId, allowedSkillIds);
    },
    async loadInstructions(skillIds, allowedSkillIds) {
      const loaded = [];
      for (const id of skillIds) {
        const skill = getAllowedSkill(id, allowedSkillIds);
        if (typeof skill.skillFile !== "string") {
          if (typeof skill.instructions === "string") {
            loaded.push({ ...skill });
            continue;
          }
          throw new AgentError(500, "SKILL_UNAVAILABLE", "A selected skill document is unavailable.");
        }
        const source = await readSkillDocument(skill.skillFile, skill.skillDirectory);
        const parsed = parseSkillDocument(source, {
          folderName: path.basename(skill.skillDirectory),
        });
        if (parsed.id !== skill.id || parsed.description !== skill.description) {
          throw new AgentError(500, "SKILL_CHANGED", "A skill changed after discovery. Restart the agent to reload it.");
        }
        loaded.push({ ...skill, instructions: parsed.instructions });
      }
      return loaded;
    },
    async loadResource(skillId, resourcePath, allowedSkillIds) {
      const skill = getAllowedSkill(skillId, allowedSkillIds);
      const safePath = validateResourcePath(resourcePath);
      if (!skill.resourcePaths?.includes(safePath)) {
        throw new AgentError(404, "SKILL_RESOURCE_NOT_FOUND", "Skill resource was not found.");
      }
      const root = await realpath(skill.skillDirectory);
      const absolute = path.resolve(root, ...safePath.split("/"));
      const resolved = await realpath(absolute).catch(() => {
        throw new AgentError(404, "SKILL_RESOURCE_NOT_FOUND", "Skill resource was not found.");
      });
      if (!isWithin(root, resolved)) {
        throw new AgentError(403, "SKILL_RESOURCE_FORBIDDEN", "Skill resource is outside its skill directory.");
      }
      const stat = await lstat(resolved);
      if (!stat.isFile() || stat.size > MAX_RESOURCE_BYTES) {
        throw new AgentError(413, "SKILL_RESOURCE_TOO_LARGE", "Skill resource is not a regular file or exceeds the size limit.");
      }
      const bytes = await readFile(resolved);
      const mediaType = RESOURCE_TYPES.get(path.extname(safePath).toLowerCase()) ?? "application/octet-stream";
      let content;
      let encoding;
      try {
        content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        encoding = "utf-8";
      } catch {
        content = bytes.toString("base64");
        encoding = "base64";
      }
      return { path: safePath, mediaType, encoding, content };
    },
    listFor(clientId, allowedSkillIds) {
      return [...skillMap.values()]
        .filter((skill) => allowedSkillIds.includes(skill.id))
        .map(publicMetadata);
    },
    selectionCatalog(allowedSkillIds) {
      return [...skillMap.values()]
        .filter((skill) => allowedSkillIds.includes(skill.id))
        .map((skill) => ({
          ...publicMetadata(skill),
          resources: [...(skill.resourcePaths ?? [])],
        }));
    },
  };
}

function validateResourcePath(resourcePath) {
  if (
    typeof resourcePath !== "string" ||
    resourcePath.length === 0 ||
    resourcePath.includes("\\") ||
    resourcePath.includes("\0") ||
    path.posix.isAbsolute(resourcePath)
  ) {
    throw new AgentError(400, "SKILL_RESOURCE_PATH_INVALID", "Skill resource path is invalid.");
  }
  const segments = resourcePath.split("/");
  if (
    segments.some((segment) => !segment || segment === "." || segment === "..") ||
    !RESOURCE_DIRECTORIES.has(segments[0])
  ) {
    throw new AgentError(400, "SKILL_RESOURCE_PATH_INVALID", "Skill resource path is invalid.");
  }
  return segments.join("/");
}

function isWithin(root, target) {
  const relative = path.relative(root, target);
  return relative !== "" && !relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative);
}

function publicMetadata(skill) {
  return {
    id: skill.id,
    name: skill.name,
    description: skill.description,
    ...(skill.license ? { license: skill.license } : {}),
    ...(skill.compatibility ? { compatibility: skill.compatibility } : {}),
    ...(Object.keys(skill.metadata ?? {}).length
      ? { metadata: { ...skill.metadata } }
      : {}),
    ...(skill.allowedTools ? { allowedTools: skill.allowedTools } : {}),
    requiredToolIds: [...(skill.requiredToolIds ?? [])],
    allowed: true,
  };
}
