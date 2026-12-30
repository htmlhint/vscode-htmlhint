"use strict";

/// <reference path="typings-custom/thenable.d.ts" />
/// <reference path="typings-custom/htmlhint.d.ts" />

/**
 * HTMLHint Language Server
 *
 * DEBUGGING: To enable debug traces for development/troubleshooting:
 * 1. Search for "// trace(" in this file
 * 2. Uncomment the trace() calls you want to enable
 * 3. Recompile with: npm run compile
 * 4. Check Output > HTMLHint channel in VS Code for debug messages
 *
 * Debug categories available:
 * - Config loading and file watching
 * - Auto-fix function execution
 * - Document validation and diagnostics
 */

import * as path from "path";
import * as fs from "fs";
import {
  createConnection,
  TextDocuments,
  Diagnostic,
  DiagnosticSeverity,
  InitializeParams,
  TextDocumentSyncKind,
  InitializeResult,
  Connection,
  CancellationToken,
  CodeActionParams,
  CodeAction,
  CodeActionKind,
  TextEdit,
} from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import * as htmlhint from "htmlhint";
import { URI } from "vscode-uri";
import ignore from "ignore";
import stripJsonComments from "strip-json-comments";

// Cache for parsed .gitignore files by path; null means the file doesn't exist
const gitignoreCache: Map<string, ReturnType<typeof ignore> | null> = new Map();

// Cache for workspace root detection to avoid repeated filesystem calls
const workspaceRootCache: Map<string, string | null> = new Map();

// The validation error last shown for each document, so the same error isn't shown
// again on every keystroke. A document's entry is removed once it validates without
// an error, so the error is shown again if it comes back. Also cleared when the
// settings or a config file change.
const shownErrors: Map<string, string> = new Map();

function showValidationError(
  connection: Connection,
  uri: string,
  message: string,
): void {
  // Several documents usually fail with the same configuration error
  const alreadyShown = [...shownErrors.values()].includes(message);
  shownErrors.set(uri, message);
  if (!alreadyShown) {
    connection.window.showErrorMessage(message);
  }
}

interface HtmlHintSettings {
  configFile: string;
  enable: boolean;
  options: Record<string, unknown>;
  optionsFile: string;
  ignoreGitignore: boolean;
}

interface Settings {
  htmlhint: HtmlHintSettings;
  [key: string]: unknown;
}

interface HtmlHintConfig {
  [key: string]: unknown;
}

let settings: Settings | null = null;
let linter: {
  verify: (_text: string, _config?: HtmlHintConfig) => htmlhint.Error[];
} | null = null;

/**
 * This variable is used to cache loaded htmlhintrc objects.  It is a dictionary from path -> config object.
 * A value of null means a .htmlhintrc object didn't exist at the given path.
 * A value of undefined means the file at this path hasn't been loaded yet, or should be reloaded because it changed
 */
const htmlhintrcOptions: Record<string, HtmlHintConfig | null | undefined> = {};

/**
 * Given an htmlhint.Error type return a VS Code server Diagnostic object
 */
function makeDiagnostic(
  problem: htmlhint.Error,
  document: TextDocument,
): Diagnostic {
  const reported = document.offsetAt({
    line: problem.line - 1,
    character: problem.col - 1,
  });
  const raw = problem.raw || "";
  let start = reported;
  let end = reported + raw.length;

  if (problem.rule.id === "spec-char-escape") {
    // The raw text is the whole text node; the position is the reported character
    end = reported + 1;
  } else if (raw.length > 0) {
    // HTMLHint doesn't always report the start of the raw text: tag rules report
    // after the tag name, and tags spanning several lines are reported on a later
    // line. Highlight the raw text itself when it contains the reported position,
    // without the whitespace that separates an attribute from the previous one.
    const rawStart = document.getText().lastIndexOf(raw, reported);
    if (rawStart !== -1 && rawStart + raw.length > reported) {
      const trimmed = raw.trim();
      const leading = trimmed ? raw.indexOf(trimmed) : 0;
      start = rawStart + leading;
      end = start + (trimmed ? trimmed.length : raw.length);
    }
  }

  return {
    range: {
      start: document.positionAt(start),
      end: document.positionAt(end),
    },
    message: problem.message,
    severity: DiagnosticSeverity.Warning,
    source: "htmlhint",
    code: problem.rule.id,
    data: {
      ruleId: problem.rule.id,
      href: `https://htmlhint.com/rules/${problem.rule.id}/`,
      raw: problem.raw,
      line: problem.line,
      col: problem.col,
    },
  };
}

/**
 * Return the plain text of a diagnostic message, which LSP 3.18 allows to be MarkupContent
 */
function getDiagnosticMessage(diagnostic: Diagnostic): string {
  return typeof diagnostic.message === "string"
    ? diagnostic.message
    : diagnostic.message.value;
}

/**
 * Get the HTMLHint configuration settings for the given HTML file.  This method will take care of whether to use
 * VS Code settings, or to use a .htmlhintrc file.
 */
function getConfiguration(filePath: string): HtmlHintConfig {
  let options: HtmlHintConfig | undefined;

  trace(`[HTMLHint Debug] Getting configuration for file: ${filePath}`);
  trace(`[HTMLHint Debug] Current settings: ${JSON.stringify(settings)}`);

  if (settings?.htmlhint) {
    if (
      settings.htmlhint.configFile &&
      settings.htmlhint.options &&
      Object.keys(settings.htmlhint.options).length > 0
    ) {
      throw new Error(
        `The configuration settings for HTMLHint are invalid. Please specify either 'htmlhint.configFile' or 'htmlhint.options', but not both.`,
      );
    }
    if (settings.htmlhint.configFile) {
      if (fs.existsSync(settings.htmlhint.configFile)) {
        options = loadConfigurationFile(settings.htmlhint.configFile);
        trace(
          `[HTMLHint Debug] Using configFile setting: ${settings.htmlhint.configFile}`,
        );
      } else {
        const configFileHint = !path.isAbsolute(settings.htmlhint.configFile)
          ? ` (resolves to '${path.resolve(settings.htmlhint.configFile)}')`
          : "";
        throw new Error(
          `The configuration settings for HTMLHint are invalid. The file '${settings.htmlhint.configFile}'${configFileHint} specified in 'htmlhint.configFile' could not be found.`,
        );
      }
    } else if (
      settings.htmlhint.options &&
      Object.keys(settings.htmlhint.options).length > 0
    ) {
      options = settings.htmlhint.options;
      trace(
        `[HTMLHint Debug] Using options setting: ${JSON.stringify(settings.htmlhint.options)}`,
      );
    } else if (settings.htmlhint && settings.htmlhint.optionsFile) {
      if (fs.existsSync(settings.htmlhint.optionsFile)) {
        options = loadConfigurationFile(settings.htmlhint.optionsFile);
        trace(
          `[HTMLHint Debug] Using optionsFile setting: ${settings.htmlhint.optionsFile}`,
        );
      } else {
        trace(
          `[HTMLHint Debug] optionsFile does not exist: ${settings.htmlhint.optionsFile}, falling back to file search`,
        );
        options = findConfigForHtmlFile(filePath);
      }
    } else {
      trace(
        `[HTMLHint Debug] No explicit config specified, searching for .htmlhintrc`,
      );
      options = findConfigForHtmlFile(filePath);
    }
  } else {
    trace(`[HTMLHint Debug] No settings available, searching for .htmlhintrc`);
    options = findConfigForHtmlFile(filePath);
  }

  // Ensure we return an object (empty object if no config found)
  options = options || {};
  trace(`[HTMLHint Debug] Final configuration: ${JSON.stringify(options)}`);
  return options;
}

/**
 * Given the path of an HTML file, this function will look in current directory & parent directories
 * to find a .htmlhintrc file to use as the linter configuration.  The settings are
 */
function findConfigForHtmlFile(base: string): HtmlHintConfig | undefined {
  trace(`[HTMLHint Debug] Looking for config starting from: ${base}`);

  if (fs.existsSync(base)) {
    // find default config file in parent directory
    if (fs.statSync(base).isDirectory() === false) {
      base = path.dirname(base);
      trace(`[HTMLHint Debug] File path detected, using directory: ${base}`);
    }

    while (base && base.length > 0) {
      // Check for both .htmlhintrc and .htmlhintrc.json files
      const configFiles = [
        path.resolve(base, ".htmlhintrc"),
        path.resolve(base, ".htmlhintrc.json"),
      ];

      for (const tmpConfigFile of configFiles) {
        trace(`[HTMLHint Debug] Checking config path: ${tmpConfigFile}`);

        // undefined means we haven't tried to load the config file at this path, so try to load it.
        if (htmlhintrcOptions[tmpConfigFile] === undefined) {
          htmlhintrcOptions[tmpConfigFile] =
            loadConfigurationFile(tmpConfigFile);
        }

        // defined, non-null value means we found a config file at the given path, so use it.
        if (htmlhintrcOptions[tmpConfigFile]) {
          trace(`[HTMLHint Debug] Using config from: ${tmpConfigFile}`);
          return htmlhintrcOptions[tmpConfigFile];
        }
      }

      // Move to parent directory
      const parentBase = path.dirname(base);
      if (parentBase === base) {
        // Reached root directory, stop searching
        break;
      }
      base = parentBase;
    }
  } else {
    trace(`[HTMLHint Debug] Base path does not exist: ${base}`);
  }

  trace(`[HTMLHint Debug] No config file found, using default rules`);
  return undefined;
}

/**
 * Given a path to a .htmlhintrc file, load it into a javascript object and return it.
 */
function loadConfigurationFile(configFile: string): HtmlHintConfig | null {
  let ruleset: HtmlHintConfig | null = null;
  trace(`[HTMLHint Debug] Attempting to load config file: ${configFile}`);
  if (fs.existsSync(configFile)) {
    trace(`[HTMLHint Debug] Config file exists, reading: ${configFile}`);
    const config = stripJsonComments(fs.readFileSync(configFile, "utf8"));
    // An empty file is treated as if it didn't exist
    if (config.trim() !== "") {
      try {
        ruleset = JSON.parse(config);
      } catch (e) {
        trace(`[HTMLHint Debug] Failed to parse config file: ${e}`);
        // Report the broken file instead of silently linting with other rules.
        // Throwing also keeps it out of the cache, so it's read again once fixed.
        throw new Error(
          `The HTMLHint configuration file '${configFile}' could not be parsed: ${isErrorWithMessage(e) ? e.message : e}`,
          { cause: e },
        );
      }
      trace(
        `[HTMLHint Debug] Successfully parsed config: ${JSON.stringify(ruleset)}`,
      );
    }
  } else {
    trace(`[HTMLHint Debug] Config file does not exist: ${configFile}`);
  }
  return ruleset;
}

function isHtmlHintRuleEnabled(value: unknown): boolean {
  if (value === undefined || value === null) {
    return false;
  }

  if (Array.isArray(value)) {
    if (value.length === 0) {
      return false;
    }
    return isHtmlHintRuleEnabled(value[0]);
  }

  if (typeof value === "boolean") {
    return value;
  }

  if (typeof value === "number") {
    return value !== 0;
  }

  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    return normalized !== "false" && normalized !== "0" && normalized !== "";
  }

  if (typeof value === "object") {
    return true;
  }

  return false;
}

function isRuleEnabledForDocument(
  document: TextDocument,
  ruleId: string,
): boolean {
  try {
    const parsedUri = URI.parse(document.uri);

    if (parsedUri.scheme !== "file") {
      trace(
        `[DEBUG] isRuleEnabledForDocument: Non-file scheme for ${document.uri}, rule ${ruleId} treated as disabled`,
      );
      return false;
    }

    const config = getConfiguration(parsedUri.fsPath);
    const ruleValue = (config as Record<string, unknown>)[ruleId];
    const enabled = isHtmlHintRuleEnabled(ruleValue);
    trace(
      `[DEBUG] isRuleEnabledForDocument: Rule ${ruleId} enabled=${enabled} for ${document.uri}`,
    );
    return enabled;
  } catch (error) {
    trace(
      `[DEBUG] isRuleEnabledForDocument: Failed to determine rule ${ruleId} for ${document.uri}: ${error}`,
    );
    return false;
  }
}

function isErrorWithMessage(err: unknown): err is { message: string } {
  return (
    typeof err === "object" &&
    err !== null &&
    "message" in err &&
    typeof (err as Record<string, unknown>).message === "string"
  );
}

function getErrorMessage(err: unknown, document: TextDocument): string {
  if (isErrorWithMessage(err)) {
    return err.message;
  }

  return `An unknown error occurred while validating file: ${document.uri}`;
}

function validateAllTextDocuments(
  connection: Connection,
  documents: TextDocument[],
): void {
  trace(
    `[DEBUG] validateAllTextDocuments called for ${documents.length} documents`,
  );

  if (!settings) {
    trace(
      `[DEBUG] Settings not loaded yet, skipping validation of all documents`,
    );
    return;
  }

  // validateTextDocument shows each distinct error once
  documents.forEach((document) => {
    trace(`[DEBUG] Revalidating document: ${document.uri}`);
    validateTextDocument(connection, document);
  });

  trace(`[DEBUG] validateAllTextDocuments completed`);
}

function validateTextDocument(
  connection: Connection,
  document: TextDocument,
): void {
  try {
    doValidate(connection, document);
    shownErrors.delete(document.uri);
  } catch (err) {
    showValidationError(
      connection,
      document.uri,
      getErrorMessage(err, document),
    );
  }
}

const connection: Connection = createConnection();
const documents: TextDocuments<TextDocument> = new TextDocuments(TextDocument);
documents.listen(connection);

function trace(message: string, verbose?: string): void {
  connection.tracer.log(message, verbose);
  // Also log to console for debugging
  connection.console.log(message);
}

type AutoFix = (
  document: TextDocument,
  diagnostic: Diagnostic,
) => CodeAction | null;

/**
 * Wrap edits to the given document in a preferred quick fix action.
 * Returns null when there are no edits.
 */
function makeFix(
  document: TextDocument,
  title: string,
  edits: TextEdit[],
  diagnostic?: Diagnostic,
): CodeAction | null {
  if (edits.length === 0) {
    return null;
  }

  const action: CodeAction = {
    title,
    kind: CodeActionKind.QuickFix,
    edit: {
      changes: {
        [document.uri]: edits,
      },
    },
    isPreferred: true,
  };

  if (diagnostic) {
    action.diagnostics = [diagnostic];
  }

  return action;
}

/**
 * The line ending used by the document, so inserted lines match the existing ones
 */
function getEol(document: TextDocument): string {
  return document.getText().includes("\r\n") ? "\r\n" : "\n";
}

/**
 * Create auto-fix action for html-lang-require rule
 */
function createHtmlLangRequireFix(
  document: TextDocument,
  diagnostic: Diagnostic,
): CodeAction | null {
  trace(
    `[DEBUG] createHtmlLangRequireFix called with diagnostic: ${JSON.stringify(diagnostic)}`,
  );

  // The raw text is the reported <html> tag, so an <html> inside a comment
  // or script earlier in the document isn't edited instead
  const htmlTagStart = findDiagnosticRawOffset(document, diagnostic);
  const htmlTag: string = diagnostic.data?.raw ?? "";
  if (htmlTagStart === -1 || !/^<html(?=[\s/>])/i.test(htmlTag)) {
    trace(`[DEBUG] createHtmlLangRequireFix: No html tag found`);
    return null;
  }
  trace(
    `[DEBUG] createHtmlLangRequireFix: Found html tag at index ${htmlTagStart}: ${htmlTag}`,
  );

  // Check if lang attribute already exists, even without a value or quotes; the rule
  // also reports an empty or invalid lang, and a second lang attribute won't fix that.
  // Quoted values are blanked out so e.g. title="a lang=b" doesn't count.
  const langAttrMatch = htmlTag
    .replace(/"[^"]*"|'[^']*'/g, '""')
    .match(/\slang(\s*=|[\s/>])/i);
  if (langAttrMatch) {
    trace(`[DEBUG] createHtmlLangRequireFix: Lang attribute already exists`);
    return null; // Lang attribute already exists
  }

  // Calculate position to insert lang attribute
  const insertPosition = document.positionAt(htmlTagStart + 5); // After "<html"
  const newText = ' lang="en"';
  trace(
    `[DEBUG] createHtmlLangRequireFix: Will insert "${newText}" at position ${JSON.stringify(insertPosition)}`,
  );

  trace(`[DEBUG] createHtmlLangRequireFix: Returning fix action`);
  return makeFix(document, 'Add lang="en" attribute to html tag', [
    { range: { start: insertPosition, end: insertPosition }, newText },
  ]);
}

/**
 * Create auto-fix action for title-require rule
 */
function createTitleRequireFix(
  document: TextDocument,
  _diagnostic: Diagnostic,
): CodeAction | null {
  const text = document.getText();
  const headMatch = text.match(/<head(\s[^>]*)?>([\s\S]*?)<\/head>/i);

  if (!headMatch) {
    return null;
  }

  const headContent = headMatch[2];
  const titleMatch = headContent.match(/<title(\s[^>]*)?>/i);

  if (titleMatch) {
    return null; // Title tag already exists
  }

  // Find a good position to insert the title tag (after meta charset if it exists, otherwise at the beginning of head)
  const headStart = headMatch.index! + headMatch[0].indexOf(">") + 1;
  const metaCharsetMatch = headContent.match(
    /<meta\s+charset\s*=\s*["'][^"']*["'][^>]*>/i,
  );

  let insertPosition: number;
  let newText: string;

  if (metaCharsetMatch) {
    const metaCharsetEnd =
      headStart + metaCharsetMatch.index! + metaCharsetMatch[0].length;
    insertPosition = metaCharsetEnd;
    newText = `${getEol(document)}    <title>Document</title>`;
  } else {
    insertPosition = headStart;
    newText = `${getEol(document)}    <title>Document</title>`;
  }

  const position = document.positionAt(insertPosition);
  return makeFix(document, "Add <title> tag", [
    { range: { start: position, end: position }, newText },
  ]);
}

/**
 * Create auto-fix action for attr-value-double-quotes rule
 */
function createAttrValueDoubleQuotesFix(
  document: TextDocument,
  diagnostic: Diagnostic,
): CodeAction | null {
  const attr = getDiagnosticAttribute(document, diagnostic);
  if (!attr || attr.separator === undefined) {
    return null;
  }

  // A double quote inside a single-quoted or unquoted value must be escaped
  const value = attr.value.replace(/"/g, "&quot;");

  return makeFix(document, "Change attribute quotes to double quotes", [
    {
      range: attr.range,
      newText: `${attr.leading}${attr.name}${attr.separator}"${value}"`,
    },
  ]);
}

/**
 * Create auto-fix action for tagname-lowercase rule
 */
function createTagnameLowercaseFix(
  document: TextDocument,
  diagnostic: Diagnostic,
): CodeAction | null {
  // The raw text is the whole start or end tag, e.g. <DIV class="a"> or </DIV>
  const offset = findDiagnosticRawOffset(document, diagnostic);
  if (offset === -1) {
    return null;
  }

  const raw: string = diagnostic.data.raw;
  const tagMatch = raw.match(/^(<\/?)([^\s/>]+)/);
  if (!tagMatch || tagMatch[2] === tagMatch[2].toLowerCase()) {
    return null;
  }

  const start = offset + tagMatch[1].length;
  return makeFix(document, "Convert tag to lowercase", [
    {
      range: {
        start: document.positionAt(start),
        end: document.positionAt(start + tagMatch[2].length),
      },
      newText: tagMatch[2].toLowerCase(),
    },
  ]);
}

/**
 * Create auto-fix action for attr-lowercase rule
 */
function createAttrLowercaseFix(
  document: TextDocument,
  diagnostic: Diagnostic,
): CodeAction | null {
  const attr = getDiagnosticAttribute(document, diagnostic);
  if (!attr || attr.name === attr.name.toLowerCase()) {
    return null;
  }

  // Only the attribute name changes; boolean attributes without a value are included
  const start = attr.offset + attr.leading.length;
  return makeFix(document, "Convert attribute to lowercase", [
    {
      range: {
        start: document.positionAt(start),
        end: document.positionAt(start + attr.name.length),
      },
      newText: attr.name.toLowerCase(),
    },
  ]);
}

/**
 * Create auto-fix action for doctype-first rule
 */
function createDoctypeFirstFix(
  document: TextDocument,
  _diagnostic: Diagnostic,
): CodeAction | null {
  const text = document.getText();

  // Check if DOCTYPE already exists (shouldn't if this rule triggered, but let's be safe)
  if (text.toLowerCase().includes("<!doctype")) {
    return null;
  }

  // Insert DOCTYPE at the beginning of the document
  const insertPosition = document.positionAt(0);
  return makeFix(document, "Add DOCTYPE html declaration", [
    {
      range: { start: insertPosition, end: insertPosition },
      newText: `<!doctype html>${getEol(document)}`,
    },
  ]);
}

/**
 * Create auto-fix action for doctype-html5 rule
 */
function createDoctypeHtml5Fix(
  document: TextDocument,
  _diagnostic: Diagnostic,
): CodeAction | null {
  const text = document.getText();

  // Find the existing DOCTYPE declaration
  const doctypeMatch = text.match(/<!DOCTYPE[^>]*>/i);
  if (!doctypeMatch) {
    return null;
  }

  const doctypeStart = doctypeMatch.index!;
  const doctypeEnd = doctypeStart + doctypeMatch[0].length;

  return makeFix(document, "Convert to HTML5 DOCTYPE", [
    {
      range: {
        start: document.positionAt(doctypeStart),
        end: document.positionAt(doctypeEnd),
      },
      newText: "<!doctype html>",
    },
  ]);
}

/**
 * Create auto-fix action for meta-charset-require rule
 */
function createMetaCharsetRequireFix(
  document: TextDocument,
  _diagnostic: Diagnostic,
): CodeAction | null {
  const text = document.getText();
  const headMatch = text.match(/<head(\s[^>]*)?>([\s\S]*?)<\/head>/i);

  if (!headMatch) {
    return null;
  }

  const headContent = headMatch[2];
  const charsetMatch = headContent.match(
    /<meta\s+charset\s*=\s*["'][^"']*["'][^>]*>/i,
  );

  if (charsetMatch) {
    return null; // Charset meta tag already exists
  }

  // Insert charset meta tag at the beginning of head (right after <head>)
  const headStart = headMatch.index! + headMatch[0].indexOf(">") + 1;
  const insertPosition = headStart;
  const shouldSelfClose = isRuleEnabledForDocument(document, "tag-self-close");
  const newText =
    `${getEol(document)}    <meta charset="UTF-8"` +
    (shouldSelfClose ? " />" : ">");

  const position = document.positionAt(insertPosition);
  return makeFix(document, 'Add <meta charset="UTF-8"> tag', [
    { range: { start: position, end: position }, newText },
  ]);
}

/**
 * Create auto-fix action for meta-viewport-require rule
 */
function createMetaViewportRequireFix(
  document: TextDocument,
  _diagnostic: Diagnostic,
): CodeAction | null {
  const text = document.getText();
  const headMatch = text.match(/<head(\s[^>]*)?>([\s\S]*?)<\/head>/i);

  if (!headMatch) {
    return null;
  }

  const headContent = headMatch[2];
  const viewportMatch = headContent.match(
    /<meta\s+name\s*=\s*["']viewport["'][^>]*>/i,
  );

  if (viewportMatch) {
    return null; // Viewport meta tag already exists
  }

  // Find a good position to insert viewport meta tag (after meta charset if it exists, otherwise at the beginning of head)
  const headStart = headMatch.index! + headMatch[0].indexOf(">") + 1;
  const metaCharsetMatch = headContent.match(
    /<meta\s+charset\s*=\s*["'][^"']*["'][^>]*>/i,
  );

  const shouldSelfClose = isRuleEnabledForDocument(document, "tag-self-close");
  trace(
    `[DEBUG] createMetaViewportRequireFix: tag-self-close enabled=${shouldSelfClose}`,
  );
  const viewportSnippet = `${getEol(document)}    <meta name="viewport" content="width=device-width"${shouldSelfClose ? " />" : ">"}`;

  let insertPosition: number;

  if (metaCharsetMatch) {
    const metaCharsetEnd =
      headStart + metaCharsetMatch.index! + metaCharsetMatch[0].length;
    insertPosition = metaCharsetEnd;
  } else {
    insertPosition = headStart;
  }

  const position = document.positionAt(insertPosition);
  return makeFix(document, 'Add <meta name="viewport"> tag', [
    { range: { start: position, end: position }, newText: viewportSnippet },
  ]);
}

/**
 * Create auto-fix action for meta-description-require rule
 */
function createMetaDescriptionRequireFix(
  document: TextDocument,
  _diagnostic: Diagnostic,
): CodeAction | null {
  const text = document.getText();
  const headMatch = text.match(/<head(\s[^>]*)?>([\s\S]*?)<\/head>/i);

  if (!headMatch) {
    return null;
  }

  const headContent = headMatch[2];
  const descriptionMatch = headContent.match(
    /<meta\s+name\s*=\s*["']description["'][^>]*>/i,
  );

  if (descriptionMatch) {
    return null; // Description meta tag already exists
  }

  // Find a good position to insert description meta tag (after charset and viewport if they exist, otherwise at the beginning of head)
  const headStart = headMatch.index! + headMatch[0].indexOf(">") + 1;
  const metaCharsetMatch = headContent.match(
    /<meta\s+charset\s*=\s*["'][^"']*["'][^>]*>/i,
  );
  const metaViewportMatch = headContent.match(
    /<meta\s+name\s*=\s*["']viewport["'][^>]*>/i,
  );

  let insertPosition: number;
  const shouldSelfClose = isRuleEnabledForDocument(document, "tag-self-close");
  const descriptionSnippet =
    `${getEol(document)}    <meta name="description" content=""` +
    (shouldSelfClose ? " />" : ">");

  if (metaViewportMatch) {
    // Insert after viewport meta tag
    const metaViewportEnd =
      headStart + metaViewportMatch.index! + metaViewportMatch[0].length;
    insertPosition = metaViewportEnd;
  } else if (metaCharsetMatch) {
    // Insert after charset meta tag
    const metaCharsetEnd =
      headStart + metaCharsetMatch.index! + metaCharsetMatch[0].length;
    insertPosition = metaCharsetEnd;
  } else {
    // Insert at the beginning of head
    insertPosition = headStart;
  }

  const position = document.positionAt(insertPosition);
  return makeFix(document, 'Add <meta name="description"> tag', [
    { range: { start: position, end: position }, newText: descriptionSnippet },
  ]);
}

/**
 * Create auto-fix action for link-rel-canonical-require rule
 */
function createLinkRelCanonicalRequireFix(
  document: TextDocument,
  _diagnostic: Diagnostic,
): CodeAction | null {
  const text = document.getText();
  const headMatch = text.match(/<head(\s[^>]*)?>([\s\S]*?)<\/head>/i);

  if (!headMatch) {
    return null;
  }

  const headContent = headMatch[2];
  const canonicalMatch = headContent.match(
    /<link\s+[^>]*rel\s*=\s*["']canonical["'][^>]*>/i,
  );

  if (canonicalMatch) {
    return null; // Canonical link tag already exists
  }

  // Find a good position to insert canonical link tag (after meta tags if they exist, otherwise at the beginning of head)
  const headStart = headMatch.index! + headMatch[0].indexOf(">") + 1;
  const metaCharsetMatch = headContent.match(
    /<meta\s+charset\s*=\s*["'][^"']*["'][^>]*>/i,
  );
  const metaViewportMatch = headContent.match(
    /<meta\s+name\s*=\s*["']viewport["'][^>]*>/i,
  );
  const metaDescriptionMatch = headContent.match(
    /<meta\s+name\s*=\s*["']description["'][^>]*>/i,
  );

  let insertPosition: number;
  const shouldSelfClose = isRuleEnabledForDocument(document, "tag-self-close");
  const canonicalSnippet =
    `${getEol(document)}    <link rel="canonical" href=""` +
    (shouldSelfClose ? " />" : ">");

  if (metaDescriptionMatch) {
    // Insert after description meta tag
    const metaDescriptionEnd =
      headStart + metaDescriptionMatch.index! + metaDescriptionMatch[0].length;
    insertPosition = metaDescriptionEnd;
  } else if (metaViewportMatch) {
    // Insert after viewport meta tag
    const metaViewportEnd =
      headStart + metaViewportMatch.index! + metaViewportMatch[0].length;
    insertPosition = metaViewportEnd;
  } else if (metaCharsetMatch) {
    // Insert after charset meta tag
    const metaCharsetEnd =
      headStart + metaCharsetMatch.index! + metaCharsetMatch[0].length;
    insertPosition = metaCharsetEnd;
  } else {
    // Insert at the beginning of head
    insertPosition = headStart;
  }

  const position = document.positionAt(insertPosition);
  return makeFix(document, 'Add <link rel="canonical"> tag', [
    { range: { start: position, end: position }, newText: canonicalSnippet },
  ]);
}

/**
 * Blank out quoted attribute values so their contents can't be mistaken for
 * attributes or for the end of the tag. The length of the text is kept.
 */
function maskQuotedValues(raw: string): string {
  return raw.replace(/"[^"]*"|'[^']*'/g, (value) =>
    value.replace(/[^"']/g, "_"),
  );
}

/**
 * The offset in a start tag's raw text at which to insert a new attribute: before
 * the closing > or />, keeping any whitespace before it. A slash directly after an
 * unquoted value is part of the value (src=a/>), so in that case the attribute is
 * inserted before the > only. Returns -1 when the tag has no closing >.
 */
function findAttributeInsertOffset(raw: string): number {
  const masked = maskQuotedValues(raw);
  const closeMatch = masked.match(/\s*\/?>$/);
  if (!closeMatch) {
    return -1;
  }
  const slashInValue =
    closeMatch[0] === "/>" &&
    /=\s*[^\s"'>]+$/.test(masked.slice(0, closeMatch.index));
  return slashInValue ? raw.length - 1 : closeMatch.index!;
}

/**
 * Create auto-fix action for alt-require rule
 */
function createAltRequireFix(
  document: TextDocument,
  diagnostic: Diagnostic,
): CodeAction | null {
  // The raw text is the whole tag, which may span several lines
  const offset = findDiagnosticRawOffset(document, diagnostic);
  if (offset === -1) {
    return null;
  }

  const raw: string = diagnostic.data.raw;
  const tagMatch = raw.match(/^<(img|area|input)(?=[\s/>])/i);
  if (!tagMatch) {
    return null;
  }

  // The rule also reports an empty alt on area[href] and input[type=image];
  // don't add a second alt attribute there
  if (/\salt(\s*=|[\s/>])/i.test(maskQuotedValues(raw))) {
    return null;
  }

  const insertOffset = findAttributeInsertOffset(raw);
  if (insertOffset === -1) {
    return null;
  }
  const insertPosition = document.positionAt(offset + insertOffset);

  return makeFix(document, "Add alt attribute", [
    {
      range: { start: insertPosition, end: insertPosition },
      newText: ' alt=""',
    },
  ]);
}

/**
 * Create auto-fix action for button-type-require rule
 */
function createButtonTypeRequireFix(
  document: TextDocument,
  diagnostic: Diagnostic,
): CodeAction | null {
  // The raw text is the whole start tag, which may span several lines
  const offset = findDiagnosticRawOffset(document, diagnostic);
  if (offset === -1) {
    return null;
  }

  const raw: string = diagnostic.data.raw;
  const tagMatch = raw.match(/^<button(?=[\s/>])/i);
  if (!tagMatch) {
    return null;
  }

  // The rule also reports an invalid type; don't add a second type attribute
  if (/\stype(\s*=|[\s/>])/i.test(maskQuotedValues(raw))) {
    return null;
  }

  const insertOffset = findAttributeInsertOffset(raw);
  if (insertOffset === -1) {
    return null;
  }
  const insertPosition = document.positionAt(offset + insertOffset);
  return makeFix(document, 'Add type="button" attribute', [
    {
      range: { start: insertPosition, end: insertPosition },
      newText: ' type="button"',
    },
  ]);
}

/**
 * Create auto-fix action for attr-no-unnecessary-whitespace rule
 */
function createAttrNoUnnecessaryWhitespaceFix(
  document: TextDocument,
  diagnostic: Diagnostic,
): CodeAction | null {
  const attr = getDiagnosticAttribute(document, diagnostic);
  if (!attr || attr.separator === undefined || attr.separator === "=") {
    return null;
  }

  return makeFix(document, "Remove unnecessary whitespace around attribute", [
    {
      range: attr.range,
      newText: `${attr.leading}${attr.name}=${attr.quote}${attr.value}${attr.quote}`,
    },
  ]);
}

/**
 * Create auto-fix action for attr-whitespace rule
 *
 * This fixes attribute values that have leading or trailing whitespace.
 * The fix removes leading and trailing spaces from attribute values.
 *
 * Example:
 * - Before: <div title=" a "></div>
 * - After:  <div title="a"></div>
 */
function createAttrWhitespaceFix(
  document: TextDocument,
  diagnostic: Diagnostic,
): CodeAction | null {
  const attr = getDiagnosticAttribute(document, diagnostic);
  if (!attr || attr.separator === undefined) {
    return null;
  }

  // Fix both problems the rule reports: leading/trailing whitespace and repeated spaces
  const value = attr.value.trim().replace(/ +(?= )/g, "");
  if (value === attr.value) {
    return null;
  }

  return makeFix(document, "Remove extra whitespace from attribute value", [
    {
      range: attr.range,
      newText: `${attr.leading}${attr.name}${attr.separator}${attr.quote}${value}${attr.quote}`,
    },
  ]);
}

/**
 * Create auto-fix action for tag-self-close rule
 *
 * This fixes void HTML elements (like img, br, hr, input, etc.) that don't properly self-close.
 * The fix converts tags ending with ">" to end with " />" to comply with self-closing tag standards.
 *
 * Example:
 * - Before: <img src="image.jpg">
 * - After:  <img src="image.jpg" />
 */
function createTagSelfCloseFix(
  document: TextDocument,
  diagnostic: Diagnostic,
): CodeAction | null {
  trace(
    `[DEBUG] createTagSelfCloseFix called with diagnostic: ${JSON.stringify(diagnostic)}`,
  );

  trace(`[DEBUG] Diagnostic range: ${JSON.stringify(diagnostic.range)}`);
  trace(`[DEBUG] Diagnostic data: ${JSON.stringify(diagnostic.data)}`);

  const text = document.getText();
  const range = diagnostic.range;
  const raw = diagnostic.data.raw; // Extract the tag with its attributes from the raw data
  if (!raw) {
    trace(`[DEBUG] createTagSelfCloseFix: No raw data found in diagnostic`);
    return null;
  }

  trace(`[DEBUG] createTagSelfCloseFix: Raw data: ${raw}`);

  // Get the position of the tag's closing '>'
  const lineStart = document.offsetAt({ line: range.start.line, character: 0 });
  const position = document.offsetAt(range.start);
  const lineContent = text.substring(
    lineStart,
    text.indexOf("\n", position) !== -1
      ? text.indexOf("\n", position)
      : text.length,
  );

  trace(`[DEBUG] createTagSelfCloseFix: Line content: ${lineContent}`);

  // Find the last character of the tag
  let tagEndIndex;

  // If raw data contains the complete tag
  if (raw.endsWith(">")) {
    tagEndIndex = document.offsetAt(range.start) + raw.length - 1;
  } else {
    // Try to find the closest '>' after the diagnostic position
    const tagStart = document.offsetAt(range.start);
    const lineText = text.substring(
      tagStart,
      text.indexOf("\n", tagStart) !== -1
        ? text.indexOf("\n", tagStart)
        : text.length,
    );
    const closeTagIndex = lineText.indexOf(">");

    if (closeTagIndex !== -1) {
      tagEndIndex = tagStart + closeTagIndex;
    } else {
      trace(
        `[DEBUG] createTagSelfCloseFix: Could not find closing '>' for tag`,
      );
      return null;
    }
  }

  if (text[tagEndIndex] !== ">") {
    trace(
      `[DEBUG] createTagSelfCloseFix: Unexpected tag ending: ${text[tagEndIndex]} at position ${tagEndIndex}`,
    );
    trace(
      `[DEBUG] Text around position: ${text.substring(tagEndIndex - 10, tagEndIndex + 10)}`,
    );
    return null;
  }

  trace(
    `[DEBUG] createTagSelfCloseFix: Found tag ending '>' at position ${tagEndIndex}`,
  );

  // Create TextEdit to replace '>' with ' />'
  const edit: TextEdit = {
    range: {
      start: document.positionAt(tagEndIndex),
      end: document.positionAt(tagEndIndex + 1),
    },
    newText: " />",
  };

  trace(
    `[DEBUG] createTagSelfCloseFix: Created edit to replace '>' with ' />'`,
  );

  const action = makeFix(document, "Add self-closing tag", [edit], diagnostic);

  trace(
    `[DEBUG] createTagSelfCloseFix: Created code action: ${JSON.stringify(action)}`,
  );

  return action;
}

/**
 * Create auto-fix action for spec-char-escape rule
 */
function createSpecCharEscapeFix(
  document: TextDocument,
  diagnostic: Diagnostic,
): CodeAction | null {
  // HTMLHint reports the exact position of the character, and names it in the message
  const charMatch = getDiagnosticMessage(diagnostic).match(/\[ ([<>]) \]/);
  if (!charMatch) {
    return null;
  }

  const start = diagnostic.range.start;
  const end = { line: start.line, character: start.character + 1 };
  if (document.getText({ start, end }) !== charMatch[1]) {
    return null;
  }

  return makeFix(document, "Escape special character", [
    {
      range: { start, end },
      newText: charMatch[1] === "<" ? "&lt;" : "&gt;",
    },
  ]);
}

/**
 * Create auto-fix action for tag-no-obsolete rule
 *
 * This fixes obsolete HTML tags by converting them to their modern equivalents.
 * Currently supports converting <acronym> tags to <abbr> tags.
 *
 * Example:
 * - Before: <acronym title="HyperText Markup Language">HTML</acronym>
 * - After:  <abbr title="HyperText Markup Language">HTML</abbr>
 */
function createTagNoObsoleteFix(
  document: TextDocument,
  diagnostic: Diagnostic,
): CodeAction | null {
  trace(
    `[DEBUG] createTagNoObsoleteFix called with diagnostic: ${JSON.stringify(diagnostic)}`,
  );

  const text = document.getText();
  const edits: TextEdit[] = [];

  // Find all acronym tags in the entire document
  const acronymPattern = /<\/?(acronym|ACRONYM)((?:\s+[^>]*?)?)\s*(\/?)>/gi;
  let match;
  const acronymTags: Array<{
    startOffset: number;
    endOffset: number;
    tagName: string;
    attributes: string;
    selfClosing: string;
    isClosingTag: boolean;
    fullMatch: string;
    line: number;
    column: number;
  }> = [];

  // Collect all acronym tags with their positions
  while ((match = acronymPattern.exec(text)) !== null) {
    const startOffset = match.index;
    const endOffset = startOffset + match[0].length;
    const tagName = match[1].toLowerCase();
    const attributes = match[2] || "";
    const selfClosing = match[3] || "";
    const isClosingTag = match[0].startsWith("</");

    // Only handle acronym tags for now
    if (tagName === "acronym") {
      const position = document.positionAt(startOffset);
      acronymTags.push({
        startOffset,
        endOffset,
        tagName,
        attributes,
        selfClosing,
        isClosingTag,
        fullMatch: match[0],
        line: position.line,
        column: position.character,
      });
    }
  }

  // Find the reported tag from the diagnostic's raw text
  const rawOffset = findDiagnosticRawOffset(document, diagnostic);
  const reportedTag = acronymTags.find((tag) => tag.startOffset === rawOffset);

  if (!reportedTag) {
    trace(`[DEBUG] createTagNoObsoleteFix: Reported acronym tag not found`);
    return null;
  }

  const replaceTag = (tag: (typeof acronymTags)[0]) => {
    edits.push({
      range: {
        start: document.positionAt(tag.startOffset),
        end: document.positionAt(tag.endOffset),
      },
      newText: tag.isClosingTag
        ? "</abbr>"
        : tag.selfClosing === "/"
          ? `<abbr${tag.attributes} />`
          : `<abbr${tag.attributes}>`,
    });
  };

  // Convert the reported tag and, when it has one, its matching partner.
  // An unclosed or unopened acronym is converted on its own.
  replaceTag(reportedTag);
  if (reportedTag.selfClosing !== "/") {
    const partner = reportedTag.isClosingTag
      ? findOpeningTag(acronymTags, reportedTag)
      : findClosingTag(acronymTags, reportedTag);
    if (partner) {
      replaceTag(partner);
    }
  }

  return makeFix(document, "Convert obsolete tag to modern equivalent", edits);
}

/**
 * Helper function to find the opening tag for a given closing tag
 */
function findOpeningTag(
  tags: Array<{
    startOffset: number;
    endOffset: number;
    tagName: string;
    attributes: string;
    selfClosing: string;
    isClosingTag: boolean;
    fullMatch: string;
    line: number;
    column: number;
  }>,
  closingTag: (typeof tags)[0],
): (typeof tags)[0] | null {
  // Walk backwards, skipping nested pairs, to find the matching opening tag
  const ordered = tags
    .filter((tag) => tag.selfClosing !== "/")
    .sort((a, b) => a.startOffset - b.startOffset);
  let depth = 0;

  for (let i = ordered.indexOf(closingTag) - 1; i >= 0; i--) {
    if (ordered[i].isClosingTag) {
      depth++;
    } else if (depth === 0) {
      return ordered[i];
    } else {
      depth--;
    }
  }

  return null;
}

/**
 * Helper function to find the closing tag for a given opening tag
 */
function findClosingTag(
  tags: Array<{
    startOffset: number;
    endOffset: number;
    tagName: string;
    attributes: string;
    selfClosing: string;
    isClosingTag: boolean;
    fullMatch: string;
    line: number;
    column: number;
  }>,
  openingTag: (typeof tags)[0],
): (typeof tags)[0] | null {
  // Walk forwards, skipping nested pairs, to find the matching closing tag
  const ordered = tags
    .filter((tag) => tag.selfClosing !== "/")
    .sort((a, b) => a.startOffset - b.startOffset);
  let depth = 0;

  for (let i = ordered.indexOf(openingTag) + 1; i < ordered.length; i++) {
    if (!ordered[i].isClosingTag) {
      depth++;
    } else if (depth === 0) {
      return ordered[i];
    } else {
      depth--;
    }
  }

  return null;
}

/**
 * Robustly find tag boundaries around a given position
 * Handles edge cases like attribute values containing < or > characters
 */
function findTagBoundaries(
  text: string,
  position: number,
): { tagStart: number; tagEnd: number } | null {
  // Start from the position and work backwards to find the opening <
  let i = position;

  // Look backwards for the start of a tag
  while (i >= 0) {
    if (text[i] === "<") {
      // Found a potential tag start, now verify it's a real tag opening
      // by checking if we can find a matching > that's not inside quotes
      const tagEndResult = findTagEnd(text, i);
      if (tagEndResult && tagEndResult.tagEnd >= position) {
        // This tag contains our position
        return { tagStart: i, tagEnd: tagEndResult.tagEnd };
      }
    }
    i--;
  }

  return null;
}

/**
 * Find the end of a tag starting at the given position, properly handling quotes
 */
function findTagEnd(text: string, tagStart: number): { tagEnd: number } | null {
  if (text[tagStart] !== "<") {
    return null;
  }

  let i = tagStart + 1;
  let inSingleQuote = false;
  let inDoubleQuote = false;

  while (i < text.length) {
    const char = text[i];

    if (char === '"' && !inSingleQuote) {
      inDoubleQuote = !inDoubleQuote;
    } else if (char === "'" && !inDoubleQuote) {
      inSingleQuote = !inSingleQuote;
    } else if (char === ">" && !inSingleQuote && !inDoubleQuote) {
      // Found the end of the tag
      return { tagEnd: i };
    } else if (char === "<" && !inSingleQuote && !inDoubleQuote) {
      // Found another tag start before closing this one - invalid
      return null;
    }

    i++;
  }

  // Reached end of text without finding tag end
  return null;
}

/**
 * Create auto-fix action for attr-no-duplication rule
 * Only fixes duplicates where the attribute values are identical
 */
function createAttrNoDuplicationFix(
  document: TextDocument,
  diagnostic: Diagnostic,
): CodeAction | null {
  trace(
    `[DEBUG] createAttrNoDuplicationFix called with diagnostic: ${JSON.stringify(diagnostic)}`,
  );

  const text = document.getText();
  // Find the tag containing the duplicate attributes
  // Look for the opening tag that contains the diagnostic position
  const diagnosticOffset = document.offsetAt(diagnostic.range.start);

  // Use robust tag boundary detection
  const tagBoundaries = findTagBoundaries(text, diagnosticOffset);
  if (!tagBoundaries) {
    trace(`[DEBUG] createAttrNoDuplicationFix: Could not find tag boundaries`);
    return null;
  }

  const { tagStart, tagEnd } = tagBoundaries;
  const tagContent = text.substring(tagStart, tagEnd + 1);
  trace(`[DEBUG] createAttrNoDuplicationFix: Found tag: ${tagContent}`);

  // Parse attributes from the tag: attribute="value", attribute='value' or attribute=value.
  // The name must follow whitespace and may contain characters such as ":" so that
  // e.g. the "href" in xlink:href isn't taken for a separate attribute
  const attrPattern =
    /(?<=\s)([^\s"'>/=]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
  const attributes: Array<{
    name: string;
    value: string;
    fullMatch: string;
    startIndex: number;
    endIndex: number;
  }> = [];

  let match;
  while ((match = attrPattern.exec(tagContent)) !== null) {
    const name = match[1].toLowerCase();
    const value = match[2] || match[3] || match[4] || "";
    attributes.push({
      name,
      value,
      fullMatch: match[0],
      startIndex: match.index,
      endIndex: match.index + match[0].length,
    });
  }

  trace(
    `[DEBUG] createAttrNoDuplicationFix: Found ${attributes.length} attributes`,
  );

  // Find duplicate attributes with the same value
  const duplicatesToRemove: typeof attributes = [];
  const seenAttributes = new Map<string, (typeof attributes)[0]>();

  for (const attr of attributes) {
    const existing = seenAttributes.get(attr.name);
    if (existing) {
      // Found a duplicate - check if values are identical
      if (existing.value === attr.value) {
        // Values are the same, we can safely remove the duplicate
        duplicatesToRemove.push(attr);
        trace(
          `[DEBUG] createAttrNoDuplicationFix: Found duplicate ${attr.name}="${attr.value}" to remove`,
        );
      } else {
        // Values are different, don't autofix
        trace(
          `[DEBUG] createAttrNoDuplicationFix: Found duplicate ${attr.name} with different values: "${existing.value}" vs "${attr.value}" - not autofixing`,
        );
        return null;
      }
    } else {
      seenAttributes.set(attr.name, attr);
    }
  }

  if (duplicatesToRemove.length === 0) {
    trace(`[DEBUG] createAttrNoDuplicationFix: No safe duplicates to remove`);
    return null;
  }

  // Create edits to remove the duplicate attributes
  const edits: TextEdit[] = [];

  // Sort duplicates by position (reverse order to avoid offset issues)
  duplicatesToRemove.sort((a, b) => b.startIndex - a.startIndex);

  for (const duplicate of duplicatesToRemove) {
    const absoluteStart = tagStart + duplicate.startIndex;
    const absoluteEnd = tagStart + duplicate.endIndex;

    // Include the leading whitespace before the attribute so the separator
    // before the next attribute (or the tag end) is preserved
    const endPos = absoluteEnd;
    let startPos = absoluteStart;
    while (startPos > tagStart && /\s/.test(text[startPos - 1])) {
      startPos--;
    }

    edits.push({
      range: {
        start: document.positionAt(startPos),
        end: document.positionAt(endPos),
      },
      newText: "",
    });

    trace(
      `[DEBUG] createAttrNoDuplicationFix: Will remove "${text.substring(startPos, endPos)}"`,
    );
  }

  const title =
    duplicatesToRemove.length === 1
      ? `Remove duplicate ${duplicatesToRemove[0].name} attribute`
      : `Remove ${duplicatesToRemove.length} duplicate attributes`;

  return makeFix(document, title, edits);
}

/**
 * Create auto-fix action for attr-value-no-duplication rule
 * Removes duplicate values within attribute values (e.g., class="btn btn primary" -> class="btn primary")
 */
function createAttrValueNoDuplicationFix(
  document: TextDocument,
  diagnostic: Diagnostic,
): CodeAction | null {
  trace(
    `[DEBUG] createAttrValueNoDuplicationFix called with diagnostic: ${JSON.stringify(diagnostic)}`,
  );

  const text = document.getText();
  const diagnosticOffset = document.offsetAt(diagnostic.range.start);

  // Use robust tag boundary detection
  const tagBoundaries = findTagBoundaries(text, diagnosticOffset);
  if (!tagBoundaries) {
    trace(
      `[DEBUG] createAttrValueNoDuplicationFix: Could not find tag boundaries`,
    );
    return null;
  }

  const { tagStart, tagEnd } = tagBoundaries;
  const tagContent = text.substring(tagStart, tagEnd + 1);
  trace(`[DEBUG] createAttrValueNoDuplicationFix: Found tag: ${tagContent}`);

  // Only fix the attribute named in the diagnostic, so other attributes whose
  // values legitimately repeat words (e.g. alt="bye bye") are left untouched
  const targetAttrMatch = getDiagnosticMessage(diagnostic).match(
    /in attribute \[ (.+?) \]/,
  );
  const targetAttrName = targetAttrMatch
    ? targetAttrMatch[1].toLowerCase()
    : null;

  // Parse attributes from the tag to find the one with duplicate values
  // The name must follow whitespace and may contain characters such as ":" so that
  // e.g. the "href" in xlink:href isn't taken for a separate attribute
  const attrPattern =
    /(?<=\s)([^\s"'>/=]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
  let match;
  const edits: TextEdit[] = [];

  while ((match = attrPattern.exec(tagContent)) !== null) {
    const attrName = match[1];
    if (targetAttrName && attrName.toLowerCase() !== targetAttrName) {
      continue;
    }
    const attrValue = match[2] || match[3] || match[4] || "";
    const fullMatch = match[0];
    const attrStartIndex = match.index;
    const attrEndIndex = match.index + fullMatch.length;

    // Check if this attribute contains duplicate values
    if (attrValue.trim()) {
      const values = attrValue.trim().split(/\s+/);
      const uniqueValues = [...new Set(values)]; // Remove duplicates while preserving order

      if (values.length !== uniqueValues.length) {
        // Found duplicates, create an edit to fix them
        const newAttrValue = uniqueValues.join(" ");
        const quote =
          match[2] !== undefined ? '"' : match[3] !== undefined ? "'" : "";
        const newFullMatch = quote
          ? `${attrName}=${quote}${newAttrValue}${quote}`
          : `${attrName}=${newAttrValue}`;

        const absoluteStart = tagStart + attrStartIndex;
        const absoluteEnd = tagStart + attrEndIndex;

        edits.push({
          range: {
            start: document.positionAt(absoluteStart),
            end: document.positionAt(absoluteEnd),
          },
          newText: newFullMatch,
        });

        trace(
          `[DEBUG] createAttrValueNoDuplicationFix: Will replace "${fullMatch}" with "${newFullMatch}"`,
        );
        break; // Only fix one attribute per diagnostic
      }
    }
  }

  return makeFix(document, "Remove duplicate values from attribute", edits);
}

/**
 * Create auto-fix action for form-method-require rule
 */
function createFormMethodRequireFix(
  document: TextDocument,
  diagnostic: Diagnostic,
): CodeAction | null {
  // The raw text is the whole start tag, which may span several lines
  const offset = findDiagnosticRawOffset(document, diagnostic);
  if (offset === -1) {
    trace(`[DEBUG] createFormMethodRequireFix: Tag not found`);
    return null;
  }

  const raw: string = diagnostic.data.raw;
  if (!/^<form(?=[\s/>])/i.test(raw)) {
    trace(`[DEBUG] createFormMethodRequireFix: Not a form tag`);
    return null;
  }

  // The rule also reports an invalid method; don't add a second method attribute.
  // Quoted values are blanked out and the name must follow whitespace, so
  // data-method="..." doesn't count.
  if (/\smethod(\s*=|[\s/>])/i.test(maskQuotedValues(raw))) {
    trace(
      `[DEBUG] createFormMethodRequireFix: Method attribute already exists`,
    );
    return null;
  }

  const insertOffset = findAttributeInsertOffset(raw);
  if (insertOffset === -1) {
    trace(
      `[DEBUG] createFormMethodRequireFix: Could not parse form tag structure`,
    );
    return null;
  }

  const position = document.positionAt(offset + insertOffset);
  return makeFix(document, 'Add method="" attribute to form', [
    { range: { start: position, end: position }, newText: ' method=""' },
  ]);
}

/**
 * Create auto-fix action for empty-tag-not-self-closed rule
 *
 * The rule reports void HTML elements (br, img, hr, input, etc.) written with
 * self-closing syntax. The fix removes the self-closing slash.
 *
 * Example transformations:
 * - <br/> → <br>
 * - <img src="test.jpg" /> → <img src="test.jpg">
 */
function createEmptyTagNotSelfClosedFix(
  document: TextDocument,
  diagnostic: Diagnostic,
): CodeAction | null {
  // The rule reports void elements written with self-closing syntax, e.g. <br />
  const offset = findDiagnosticRawOffset(document, diagnostic);
  if (offset === -1) {
    trace(`[DEBUG] createEmptyTagNotSelfClosedFix: Tag not found`);
    return null;
  }

  const raw: string = diagnostic.data.raw;
  const tagMatch = raw.match(/^<([^\s/>]+)/);
  const closeMatch = raw.match(/\s*\/>$/);
  if (!tagMatch || !closeMatch) {
    trace(`[DEBUG] createEmptyTagNotSelfClosedFix: Tag is not self-closed`);
    return null;
  }

  const tagName = tagMatch[1].toLowerCase();
  return makeFix(
    document,
    `Remove self-closing syntax from ${tagName} tag`,
    [
      {
        range: {
          start: document.positionAt(offset + closeMatch.index!),
          end: document.positionAt(offset + raw.length),
        },
        newText: ">",
      },
    ],
    diagnostic,
  );
}

/**
 * Find the document offset of the raw source reported by a diagnostic.
 * HTMLHint positions are not always the start of the raw text (tag diagnostics point
 * after the tag name, and tags spanning multiple lines are reported on a later line),
 * so the occurrence closest to the reported position is used.
 */
function findDiagnosticRawOffset(
  document: TextDocument,
  diagnostic: Diagnostic,
): number {
  const raw = diagnostic.data?.raw;
  if (typeof raw !== "string" || raw.length === 0) {
    return -1;
  }

  const text = document.getText();
  const diagnosticOffset = document.offsetAt(diagnostic.range.start);
  const before = text.lastIndexOf(raw, diagnosticOffset);
  const after = text.indexOf(raw, diagnosticOffset);

  // A copy that contains the reported position is the one reported, even when
  // the next copy starts closer (e.g. "<img><img>" is reported 4 characters in)
  if (before !== -1 && before + raw.length > diagnosticOffset) {
    return before;
  }
  if (before === -1) {
    return after;
  }
  if (after === -1) {
    return before;
  }
  return diagnosticOffset - before <= after - diagnosticOffset ? before : after;
}

/**
 * Parse the attribute reported by an attribute-level diagnostic. HTMLHint reports the
 * attribute's raw source including its leading whitespace, e.g. ` class='a'` or ` DISABLED`.
 */
function getDiagnosticAttribute(
  document: TextDocument,
  diagnostic: Diagnostic,
): {
  offset: number;
  range: Diagnostic["range"];
  leading: string;
  name: string;
  separator: string | undefined;
  quote: string;
  value: string;
} | null {
  const offset = findDiagnosticRawOffset(document, diagnostic);
  if (offset === -1) {
    return null;
  }

  const raw: string = diagnostic.data.raw;
  const attrMatch = raw.match(
    /^(\s*)([^\s"'>/=]+)(?:(\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?$/,
  );
  if (!attrMatch) {
    return null;
  }

  const quote =
    attrMatch[4] !== undefined ? '"' : attrMatch[5] !== undefined ? "'" : "";
  return {
    offset,
    range: {
      start: document.positionAt(offset),
      end: document.positionAt(offset + raw.length),
    },
    leading: attrMatch[1],
    name: attrMatch[2],
    separator: attrMatch[3],
    quote,
    value: attrMatch[4] ?? attrMatch[5] ?? attrMatch[6] ?? "",
  };
}

/**
 * Create auto-fix action for attr-value-single-quotes rule
 */
function createAttrValueSingleQuotesFix(
  document: TextDocument,
  diagnostic: Diagnostic,
): CodeAction | null {
  const offset = findDiagnosticRawOffset(document, diagnostic);
  if (offset === -1) {
    trace(`[DEBUG] createAttrValueSingleQuotesFix: Attribute not found`);
    return null;
  }

  // The raw attribute includes its leading whitespace, which is preserved
  const raw: string = diagnostic.data.raw;
  const attrMatch = raw.match(
    /^(\s*[^\s=]+\s*=\s*)(?:"([^"]*)"|([^\s"'`=<>]+))$/,
  );
  if (!attrMatch) {
    trace(`[DEBUG] createAttrValueSingleQuotesFix: Unsupported attribute`);
    return null;
  }

  const value = (attrMatch[2] ?? attrMatch[3]).replace(/'/g, "&#39;");

  return makeFix(document, "Change attribute quotes to single quotes", [
    {
      range: {
        start: document.positionAt(offset),
        end: document.positionAt(offset + raw.length),
      },
      newText: `${attrMatch[1]}'${value}'`,
    },
  ]);
}

/**
 * Create auto-fix action for attr-unsafe-chars rule
 */
function createAttrUnsafeCharsFix(
  document: TextDocument,
  diagnostic: Diagnostic,
): CodeAction | null {
  const offset = findDiagnosticRawOffset(document, diagnostic);
  if (offset === -1) {
    trace(`[DEBUG] createAttrUnsafeCharsFix: Attribute not found`);
    return null;
  }

  // Same character set as the HTMLHint attr-unsafe-chars rule
  const unsafeChars =
    // eslint-disable-next-line no-control-regex, no-misleading-character-class
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u0600-\u0604\u070f\u17b4\u17b5\u200c-\u200f\u2028-\u202f\u2060-\u206f\ufeff\ufff0-\uffff]/g;
  // Leave the whitespace separating the attribute from the previous one untouched
  const raw: string = diagnostic.data.raw;
  const leadingWhitespace = raw.match(/^\s*/)![0];
  const newText =
    leadingWhitespace +
    raw.slice(leadingWhitespace.length).replace(unsafeChars, "");

  if (newText === raw) {
    return null;
  }

  return makeFix(document, "Remove unsafe characters from attribute value", [
    {
      range: {
        start: document.positionAt(offset),
        end: document.positionAt(offset + raw.length),
      },
      newText,
    },
  ]);
}

/**
 * Create auto-fix action for frame-title-require rule
 */
function createFrameTitleRequireFix(
  document: TextDocument,
  diagnostic: Diagnostic,
): CodeAction | null {
  const offset = findDiagnosticRawOffset(document, diagnostic);
  if (offset === -1) {
    trace(`[DEBUG] createFrameTitleRequireFix: Tag not found`);
    return null;
  }

  const raw: string = diagnostic.data.raw;
  const tagMatch = raw.match(/^<(i?frame)(?=[\s/>])/i);
  if (!tagMatch) {
    trace(`[DEBUG] createFrameTitleRequireFix: Not a frame or iframe tag`);
    return null;
  }

  // An empty aria-label still triggers the rule; don't add a duplicate
  if (
    /\saria-label(\s*=|[\s/>])/i.test(raw.replace(/"[^"]*"|'[^']*'/g, '""'))
  ) {
    trace(`[DEBUG] createFrameTitleRequireFix: aria-label already exists`);
    return null;
  }

  // Insert directly after the tag name
  const insertPosition = document.positionAt(offset + tagMatch[0].length);
  return makeFix(document, "Add aria-label attribute", [
    {
      range: { start: insertPosition, end: insertPosition },
      newText: ' aria-label=""',
    },
  ]);
}

/**
 * Auto-fix functions keyed by HTMLHint rule ID
 */
const autoFixes: Record<string, AutoFix> = {
  "alt-require": createAltRequireFix,
  "attr-lowercase": createAttrLowercaseFix,
  "attr-no-duplication": createAttrNoDuplicationFix,
  "attr-no-unnecessary-whitespace": createAttrNoUnnecessaryWhitespaceFix,
  "attr-unsafe-chars": createAttrUnsafeCharsFix,
  "attr-value-double-quotes": createAttrValueDoubleQuotesFix,
  "attr-value-no-duplication": createAttrValueNoDuplicationFix,
  "attr-value-single-quotes": createAttrValueSingleQuotesFix,
  "attr-whitespace": createAttrWhitespaceFix,
  "button-type-require": createButtonTypeRequireFix,
  "doctype-first": createDoctypeFirstFix,
  "doctype-html5": createDoctypeHtml5Fix,
  "empty-tag-not-self-closed": createEmptyTagNotSelfClosedFix,
  "form-method-require": createFormMethodRequireFix,
  "frame-title-require": createFrameTitleRequireFix,
  "html-lang-require": createHtmlLangRequireFix,
  "link-rel-canonical-require": createLinkRelCanonicalRequireFix,
  "meta-charset-require": createMetaCharsetRequireFix,
  "meta-description-require": createMetaDescriptionRequireFix,
  "meta-viewport-require": createMetaViewportRequireFix,
  "spec-char-escape": createSpecCharEscapeFix,
  "tag-no-obsolete": createTagNoObsoleteFix,
  "tag-self-close": createTagSelfCloseFix,
  "tagname-lowercase": createTagnameLowercaseFix,
  "title-require": createTitleRequireFix,
};

/**
 * Create auto-fix actions for supported rules
 */
async function createAutoFixes(
  document: TextDocument,
  diagnostics: Diagnostic[],
): Promise<CodeAction[]> {
  trace(
    `[DEBUG] createAutoFixes called with ${diagnostics.length} diagnostics`,
  );
  const actions: CodeAction[] = [];

  for (const diagnostic of diagnostics) {
    trace(`[DEBUG] Processing diagnostic: ${JSON.stringify(diagnostic)}`);
    const ruleId = diagnostic.data?.ruleId;
    trace(`[DEBUG] Using ruleId: ${ruleId}`);

    if (!ruleId) {
      trace(`[DEBUG] Skipping diagnostic without ruleId`);
      continue;
    }

    try {
      const autoFix = Object.hasOwn(autoFixes, ruleId)
        ? autoFixes[ruleId]
        : undefined;
      if (!autoFix) {
        trace(`[DEBUG] No autofix function found for rule: ${ruleId}`);
        continue;
      }

      const fix = autoFix(document, diagnostic);

      if (fix) {
        trace(`[DEBUG] Adding fix for rule ${ruleId}`);
        actions.push(fix);
      } else {
        trace(`[DEBUG] No fix created for rule ${ruleId}`);
      }
    } catch (error) {
      trace(`[DEBUG] Error in autofix for rule ${ruleId}: ${error}`);
    }
  }

  trace(`[DEBUG] Returning ${actions.length} auto-fix actions`);
  trace(`[DEBUG] Code actions: ${JSON.stringify(actions)}`);

  return actions;
}

/**
 * The 0-based line that HTMLHint matches comment directives such as
 * htmlhint-disable-next-line against. For a tag or attribute this is the line the
 * tag starts on, even when the problem is shown on a later line of the tag.
 */
function getDirectiveLine(
  document: TextDocument,
  diagnostic: Diagnostic,
): number {
  if (diagnostic.data?.ruleId !== "spec-char-escape") {
    const tag = findTagBoundaries(
      document.getText(),
      document.offsetAt(diagnostic.range.start),
    );
    if (tag) {
      return document.positionAt(tag.tagStart).line;
    }
  }
  return diagnostic.range.start.line;
}

/**
 * Suppress a rule for the diagnostic's line by adding an
 * <!-- htmlhint-disable-next-line rule-id --> comment above it. If the line above
 * already has such a comment, the rule is appended to it.
 */
function createDisableNextLineAction(
  document: TextDocument,
  diagnostic: Diagnostic,
): CodeAction | null {
  const ruleId = diagnostic.data?.ruleId;
  if (typeof ruleId !== "string" || !ruleId) {
    return null;
  }

  const lineIndex = getDirectiveLine(document, diagnostic);
  const text = document.getText();
  const lines = text.split(/\r?\n/);
  const lineText = lines[lineIndex];
  if (lineText === undefined) {
    return null;
  }

  const title = `Disable ${ruleId} for this line`;
  const previousLine = lineIndex > 0 ? lines[lineIndex - 1] : undefined;
  // HTMLHint only honors the first directive on a line, wherever it appears
  const existing = previousLine?.match(
    /<!--\s*htmlhint-(disable|enable)(-next-line)?(?:\s+([^\r\n]+?))?\s*-->/i,
  );

  if (
    existing?.index !== undefined &&
    existing[1].toLowerCase() === "disable" &&
    existing[2]
  ) {
    // Without a rule list the comment already disables every rule
    if (!existing[3]) {
      return null;
    }

    const rules = existing[3].split(/\s+/).filter((rule) => rule.length > 0);
    if (rules.includes(ruleId)) {
      return null;
    }

    // Replace only the directive so any surrounding content on the line is kept
    return makeFix(
      document,
      title,
      [
        {
          range: {
            start: { line: lineIndex - 1, character: existing.index },
            end: {
              line: lineIndex - 1,
              character: existing.index + existing[0].length,
            },
          },
          newText: `<!-- htmlhint-disable-next-line ${[...rules, ruleId].join(" ")} -->`,
        },
      ],
      diagnostic,
    );
  }

  const indent = lineText.match(/^\s*/)?.[0] ?? "";
  const eol = getEol(document);

  return makeFix(
    document,
    title,
    [
      {
        range: {
          start: { line: lineIndex, character: 0 },
          end: { line: lineIndex, character: 0 },
        },
        newText: `${indent}<!-- htmlhint-disable-next-line ${ruleId} -->${eol}`,
      },
    ],
    diagnostic,
  );
}

connection.onInitialize(
  (_params: InitializeParams, _token: CancellationToken) => {
    // Since Files API is no longer available, we'll use embedded htmlhint directly
    linter = (htmlhint.default ||
      htmlhint.HTMLHint ||
      htmlhint) as typeof linter;

    const result: InitializeResult = {
      capabilities: {
        textDocumentSync: TextDocumentSyncKind.Incremental,
        // codeActionProvider is intentionally not advertised: the client registers its own
        // provider that forwards diagnostic data to this server's textDocument/codeAction
        // handler. Advertising it would make the language client register a second
        // provider and every quick fix would be listed twice.
        workspace: {
          workspaceFolders: {
            supported: true,
          },
        },
      },
    };
    return result;
  },
);

// Set up file watchers and request initial configuration after initialization
connection.onInitialized(() => {
  trace("[DEBUG] Server initialized, requesting initial configuration");

  // Request initial configuration
  connection.workspace
    .getConfiguration("htmlhint")
    .then((config) => {
      trace("[DEBUG] Initial configuration loaded");
      settings = { htmlhint: config };

      // Only validate documents after configuration is loaded
      validateAllTextDocuments(connection, documents.all());
    })
    .catch((error) => {
      trace("[DEBUG] Failed to load initial configuration: " + error);
      // Set default settings and validate with default configuration
      settings = {
        htmlhint: {
          enable: true,
          options: {},
          configFile: "",
          optionsFile: "",
          ignoreGitignore: false,
        },
      };
      validateAllTextDocuments(connection, documents.all());
    });
});

function doValidate(connection: Connection, document: TextDocument): void {
  try {
    // Check if configuration has been loaded yet
    if (!settings) {
      trace("[DEBUG] Configuration not yet loaded, skipping validation");
      return;
    }

    const uri = document.uri;
    // Convert URI to file path using vscode-uri
    const fsPath = URI.parse(uri).fsPath;

    trace(`[DEBUG] doValidate called for: ${fsPath}`);

    // Respect the htmlhint.enable setting
    if (settings.htmlhint.enable === false) {
      trace(`[DEBUG] HTMLHint is disabled, clearing diagnostics`);
      connection.sendDiagnostics({ uri, diagnostics: [] });
      return;
    }

    // Check if file should be ignored based on .gitignore
    if (settings.htmlhint.ignoreGitignore) {
      // Find workspace root by looking for .git directory or .gitignore file
      const workspaceRoot = findWorkspaceRoot(fsPath);
      if (workspaceRoot && shouldIgnoreFile(fsPath, workspaceRoot)) {
        trace(
          `[DEBUG] File ${fsPath} is ignored by .gitignore, skipping validation`,
        );
        // Clear any existing diagnostics for this file
        connection.sendDiagnostics({ uri, diagnostics: [] });
        return;
      }
    }

    const contents = document.getText();

    const config = getConfiguration(fsPath);
    trace(`[DEBUG] Loaded config: ${JSON.stringify(config)}`);

    // HTMLHint adds the rules of an inline <!-- htmlhint ... --> comment to the ruleset
    // it is given (or to its own default ruleset when given an empty one), so pass a
    // copy; otherwise the cached config, and every other document, would get them too.
    const ruleset: HtmlHintConfig = {
      ...(Object.keys(config).length > 0
        ? config
        : (linter as { defaultRuleset?: HtmlHintConfig }).defaultRuleset),
    };
    const errors: htmlhint.Error[] = linter.verify(contents, ruleset);
    trace(`[DEBUG] HTMLHint found ${errors.length} errors`);

    const diagnostics: Diagnostic[] = [];
    if (errors.length > 0) {
      errors.forEach((each) => {
        trace(`[DEBUG] Error found: ${each.rule.id} - ${each.message}`);
        diagnostics.push(makeDiagnostic(each, document));
      });
    }

    trace(`[DEBUG] Sending ${diagnostics.length} diagnostics to VS Code`);
    connection.sendDiagnostics({ uri, diagnostics });
  } catch (err) {
    trace(`[DEBUG] doValidate error: ${err}`);
    if (isErrorWithMessage(err)) {
      throw new Error(err.message, { cause: err });
    }
    throw err;
  }
}

// A text document has been opened or changed. Validate the document.
// TextDocuments fires onDidChangeContent on open as well, so no separate onDidOpen handler is needed.
documents.onDidChangeContent((event) => {
  trace(`[DEBUG] Document content changed: ${event.document.uri}`);
  validateTextDocument(connection, event.document);
});

// Send an empty array of diagnostics to stop displaying them on a closed file.
// Use documents.onDidClose rather than connection.onDidCloseTextDocument, which would
// replace the TextDocuments handler and leave closed documents in documents.all().
documents.onDidClose((event) => {
  const uri = event.document.uri;
  trace(`[DEBUG] Document closed: ${uri}`);
  shownErrors.delete(uri);
  connection.sendDiagnostics({ uri, diagnostics: [] });
});

// The VS Code htmlhint settings have changed. Revalidate all documents.
connection.onDidChangeConfiguration((params) => {
  trace(`[DEBUG] Configuration changed`);

  // Request the updated configuration from the client
  connection.workspace
    .getConfiguration("htmlhint")
    .then((config) => {
      trace(`[DEBUG] Updated configuration loaded: ${JSON.stringify(config)}`);
      settings = { htmlhint: config };

      // Clear all cached config files when settings change
      Object.keys(htmlhintrcOptions).forEach((configPath) => {
        htmlhintrcOptions[configPath] = undefined;
      });

      // Clear gitignore cache when settings change
      gitignoreCache.clear();

      // Show validation errors again for the new settings
      shownErrors.clear();

      // Clear workspace root cache when settings change
      workspaceRootCache.clear();

      trace(`[DEBUG] Triggering revalidation due to settings change`);
      validateAllTextDocuments(connection, documents.all());
    })
    .catch((error) => {
      trace(`[DEBUG] Failed to load updated configuration: ${error}`);
      // Fall back to params.settings if available
      if (params.settings) {
        settings = params.settings;
        Object.keys(htmlhintrcOptions).forEach((configPath) => {
          htmlhintrcOptions[configPath] = undefined;
        });
        gitignoreCache.clear();
        workspaceRootCache.clear();
        shownErrors.clear();
        validateAllTextDocuments(connection, documents.all());
      }
    });
});

// The watched .htmlhintrc has changed. Clear out the last loaded config, and revalidate all documents.
connection.onDidChangeWatchedFiles((params) => {
  trace(`[DEBUG] File watcher triggered with ${params.changes.length} changes`);

  let shouldRevalidate = false;

  for (let i = 0; i < params.changes.length; i++) {
    // Convert URI to file path using vscode-uri
    const uri = params.changes[i].uri;
    const fsPath = URI.parse(uri).fsPath;

    trace(`[DEBUG] Processing config file change: ${fsPath}`);
    trace(`[DEBUG] Change type: ${params.changes[i].type}`);

    // Process .htmlhintrc files
    if (fsPath.endsWith(".htmlhintrc") || fsPath.endsWith(".htmlhintrc.json")) {
      shouldRevalidate = true;

      // Clear the specific config file from cache
      htmlhintrcOptions[fsPath] = undefined;

      // Also clear all related configs in parent directories to ensure proper reload
      const dir = path.dirname(fsPath);
      Object.keys(htmlhintrcOptions).forEach((configPath) => {
        if (configPath.startsWith(dir)) {
          trace(`[DEBUG] Clearing cached config: ${configPath}`);
          htmlhintrcOptions[configPath] = undefined;
        }
      });

      // Clear all cached configs to be safe
      trace(`[DEBUG] Clearing all cached configs for safety`);
      Object.keys(htmlhintrcOptions).forEach((configPath) => {
        htmlhintrcOptions[configPath] = undefined;
      });
    }

    // Process .gitignore files
    if (fsPath.endsWith(".gitignore")) {
      shouldRevalidate = true;

      // Clear gitignore cache when .gitignore changes
      trace(`[DEBUG] .gitignore file changed, clearing cache`);
      gitignoreCache.clear();

      // Clear workspace root cache since it depends on .gitignore detection
      workspaceRootCache.clear();
    }
  }

  if (shouldRevalidate) {
    shownErrors.clear();
    trace(`[DEBUG] Triggering revalidation of all documents`);
    // Force revalidation of all documents
    validateAllTextDocuments(connection, documents.all());
  } else {
    trace(`[DEBUG] No relevant files changed, skipping revalidation`);
  }
});

interface LSPCodeAction {
  title: string;
  kind?: string;
  diagnostics?: Diagnostic[];
  isPreferred?: boolean;
  edit?: {
    changes: {
      [uri: string]: {
        range: {
          start: { line: number; character: number };
          end: { line: number; character: number };
        };
        newText: string;
      }[];
    };
  };
}

// Handle code action requests for auto-fixes
connection.onRequest(
  "textDocument/codeAction",
  async (params: CodeActionParams): Promise<LSPCodeAction[]> => {
    const { textDocument, range, context } = params;
    const uri = textDocument.uri;
    const document = documents.get(uri);

    if (!document) {
      trace(`[DEBUG] No document found for uri: ${uri}`);
      return [];
    }

    try {
      trace(`[DEBUG] Code action requested for ${uri}`);
      trace(`[DEBUG] Range: ${JSON.stringify(range)}`);
      trace(
        `[DEBUG] Context diagnostics: ${JSON.stringify(context.diagnostics)}`,
      );

      // Normalize range if it's in array format [start, end]
      const normalizedRange = Array.isArray(range)
        ? { start: range[0], end: range[1] }
        : range;

      // Ensure range has proper structure
      if (
        !normalizedRange.start ||
        !normalizedRange.end ||
        typeof normalizedRange.start.line !== "number" ||
        typeof normalizedRange.end.line !== "number"
      ) {
        trace(`[DEBUG] Invalid range format: ${JSON.stringify(range)}`);
        return [];
      }

      // Filter diagnostics to only include those that intersect with the range
      const filteredDiagnostics = context.diagnostics.filter((diagnostic) => {
        // Ensure the diagnostic has a properly structured range
        if (
          !diagnostic.range ||
          typeof diagnostic.range.start?.line !== "number" ||
          typeof diagnostic.range.end?.line !== "number"
        ) {
          trace(
            `[DEBUG] Skipping diagnostic with invalid range: ${JSON.stringify(diagnostic)}`,
          );
          return false;
        }

        const diagnosticRange = diagnostic.range;
        return (
          diagnosticRange.start.line <= normalizedRange.end.line &&
          diagnosticRange.end.line >= normalizedRange.start.line
        );
      });

      trace(
        `[DEBUG] Filtered diagnostics: ${JSON.stringify(filteredDiagnostics)}`,
      );

      if (filteredDiagnostics.length === 0) {
        trace(`[DEBUG] No diagnostics intersect with the range`);
        return [];
      }

      // Create auto-fixes for each diagnostic
      const fixActions: CodeAction[] = [];
      const disableActions: CodeAction[] = [];
      const disabledRuleLines = new Set<string>();
      for (const diagnostic of filteredDiagnostics) {
        trace(
          `[DEBUG] Creating fixes for diagnostic: ${JSON.stringify(diagnostic)}`,
        );
        trace(`[DEBUG] Diagnostic data: ${JSON.stringify(diagnostic.data)}`);
        trace(`[DEBUG] Diagnostic code: ${JSON.stringify(diagnostic.code)}`);

        // Ensure diagnostic has the required data
        const enhancedDiagnostic = {
          ...diagnostic,
          data: diagnostic.data || {
            ruleId: diagnostic.code,
            href: diagnostic.codeDescription?.href,
            line: diagnostic.range.start.line + 1,
            col: diagnostic.range.start.character + 1,
            raw:
              diagnostic.code === "tag-self-close"
                ? document
                    .getText()
                    .substring(
                      document.offsetAt(diagnostic.range.start),
                      document.offsetAt(diagnostic.range.end),
                    )
                : getDiagnosticMessage(diagnostic).split(" ")[0],
          },
        };

        const fixes = await createAutoFixes(document, [enhancedDiagnostic]);
        trace(
          `[DEBUG] Created ${fixes.length} fixes for diagnostic: ${JSON.stringify(enhancedDiagnostic)}`,
        );

        // Offer one disable action per rule and line, listed after all autofixes
        const disableKey = `${getDirectiveLine(document, enhancedDiagnostic)}:${enhancedDiagnostic.data?.ruleId}`;
        if (!disabledRuleLines.has(disableKey)) {
          disabledRuleLines.add(disableKey);
          const disableAction = createDisableNextLineAction(
            document,
            enhancedDiagnostic,
          );
          if (disableAction) {
            disableAction.isPreferred = false;
            disableActions.push(disableAction);
          }
        }

        fixActions.push(...fixes);
      }

      const codeActions: LSPCodeAction[] = [
        ...fixActions,
        ...disableActions,
      ].map((fix) => ({
        title: fix.title,
        kind: fix.kind,
        diagnostics: fix.diagnostics,
        isPreferred: fix.isPreferred,
        edit: fix.edit
          ? {
              changes: fix.edit.documentChanges
                ? {
                    [uri]: (fix.edit.documentChanges[0] as any).edits || [],
                  }
                : fix.edit.changes && fix.edit.changes[uri]
                  ? {
                      [uri]: fix.edit.changes[uri].map((change) => ({
                        range: {
                          start: {
                            line: change.range.start.line,
                            character: change.range.start.character,
                          },
                          end: {
                            line: change.range.end.line,
                            character: change.range.end.character,
                          },
                        },
                        newText: change.newText,
                      })),
                    }
                  : { [uri]: [] },
            }
          : undefined,
      }));

      trace(`[DEBUG] Created ${codeActions.length} auto-fix actions`);
      trace(`[DEBUG] Code actions: ${JSON.stringify(codeActions)}`);

      return codeActions;
    } catch (error) {
      trace(`Error creating code actions: ${error}`);
      return [];
    }
  },
);

connection.listen();

/**
 * Load and cache the patterns of the .gitignore file in the given directory
 */
function getGitignore(dir: string): ReturnType<typeof ignore> | null {
  const gitignorePath = path.join(dir, ".gitignore");
  if (gitignoreCache.has(gitignorePath)) {
    return gitignoreCache.get(gitignorePath);
  }

  const ig = fs.existsSync(gitignorePath)
    ? ignore().add(fs.readFileSync(gitignorePath, "utf8"))
    : null;
  gitignoreCache.set(gitignorePath, ig);
  return ig;
}

/**
 * Check if a file should be ignored based on .gitignore patterns. Like Git, every
 * .gitignore from the workspace root down to the file's folder is applied, each
 * relative to its own folder, with deeper files taking precedence.
 */
function shouldIgnoreFile(filePath: string, workspaceRoot: string): boolean {
  try {
    const dirs: string[] = [];
    let dir = path.dirname(filePath);
    while (true) {
      dirs.unshift(dir);
      if (dir === workspaceRoot) {
        break;
      }
      const parentDir = path.dirname(dir);
      if (parentDir === dir) {
        // The file is not inside the workspace root
        return false;
      }
      dir = parentDir;
    }

    // Whether a path is ignored by the .gitignore files of the given folders
    const isIgnored = (
      target: string,
      gitignoreDirs: string[],
      isDir: boolean,
    ): boolean => {
      let ignored = false;
      for (const gitignoreDir of gitignoreDirs) {
        const ig = getGitignore(gitignoreDir);
        if (!ig) {
          continue;
        }
        const relativePath = path.relative(gitignoreDir, target);
        const result = ig.test(isDir ? `${relativePath}/` : relativePath);
        if (result.ignored) {
          ignored = true;
        } else if (result.unignored) {
          ignored = false;
        }
      }
      return ignored;
    };

    // Like Git, a file can't be re-included by a negation in a deeper .gitignore
    // once one of its parent folders is ignored
    for (let i = 1; i < dirs.length; i++) {
      if (isIgnored(dirs[i], dirs.slice(0, i), true)) {
        return true;
      }
    }
    return isIgnored(filePath, dirs, false);
  } catch (error) {
    trace(`[DEBUG] Error checking .gitignore for ${filePath}: ${error}`);
    return false; // On error, don't ignore the file
  }
}

/**
 * Find the workspace root directory: the closest folder containing .git, or when
 * the file isn't in a Git repository, the closest folder containing a .gitignore file.
 * A .gitignore in a subfolder must not hide the ones in the folders above it.
 */
function findWorkspaceRoot(filePath: string): string | null {
  try {
    const cacheKey = path.dirname(filePath);
    if (workspaceRootCache.has(cacheKey)) {
      return workspaceRootCache.get(cacheKey);
    }

    let gitRoot: string | null = null;
    let closestGitignoreDir: string | null = null;
    let currentDir = cacheKey;

    while (true) {
      if (fs.existsSync(path.join(currentDir, ".git"))) {
        gitRoot = currentDir;
        break;
      }
      if (
        closestGitignoreDir === null &&
        fs.existsSync(path.join(currentDir, ".gitignore"))
      ) {
        closestGitignoreDir = currentDir;
      }

      const parentDir = path.dirname(currentDir);
      if (parentDir === currentDir) {
        break; // Reached root
      }
      currentDir = parentDir;
    }

    const root = gitRoot ?? closestGitignoreDir;
    workspaceRootCache.set(cacheKey, root);
    return root;
  } catch (error) {
    trace(`[DEBUG] Error finding workspace root for ${filePath}: ${error}`);
    return null;
  }
}
